"""Baut die Android-Test-APK des cwlm-viewers – ohne Android Studio und ohne Gradle.

Die App ist eine WebView-Hülle (src/.../MainActivity.java) um die Web-App in ../app.
index.html und cwlm-reader.js werden zu einer einzigen Seite zusammengefügt, die die App direkt
lädt – ohne Netzwerk und ohne weitere Dateien.

Benötigt (Standard unter %LOCALAPPDATA%\\cwlm-build\\x, anders per --tools):
    jdk/jdk-17*/            Eclipse Temurin JDK 17
    bt/android-14/          Android build-tools 34.0.0
    pf/android-34/          Android platform 34
und die Java-Bibliotheken für den SMB-Zugriff (Standard %LOCALAPPDATA%\\cwlm-build\\dl\\libs, anders per --libs):
    smbj-0.15.0, asn-one-0.6.0, mbassador-1.3.2, slf4j-api-2.0.18, bcprov-jdk18on-1.85.2 (Maven Central)

Aufruf:
    python build.py            -> build/ruestcenter-listen-debug.apk

Signiert wird mit einem Debug-Schlüssel (%LOCALAPPDATA%\\cwlm-build\\debug.keystore, wird beim
ersten Mal erzeugt). Für Updates muss dieselbe Datei verwendet werden, sonst lässt Android die
neue Version nicht über die alte installieren.
"""
import argparse
import glob
import json
import os
import re
import shutil
import struct
import subprocess
import sys
import zipfile

HERE = os.path.dirname(os.path.abspath(__file__))
WEB = os.path.join(HERE, "..", "app")
APK_NAME = "ruestcenter-listen-debug.apk"


def run(cmd, **kw):
    print(">", " ".join(os.path.basename(c) if i == 0 else c for i, c in enumerate(cmd))[:200])
    subprocess.run(cmd, check=True, **kw)


REQUIRED_ENTRIES = {"AndroidManifest.xml", "classes.dex", "resources.arsc", "assets/index.html"}


def raw_zip_names(path):
    """Eintragsnamen roh aus dem ZIP-Verzeichnis lesen. (Pythons zipfile wandelt unter Windows
    "\\" still in "/" um und würde einen kaputten Namen verdecken.)"""
    data = open(path, "rb").read()
    eocd = data.rfind(b"PK\x05\x06")
    count, pos = struct.unpack_from("<H", data, eocd + 10)[0], struct.unpack_from("<I", data, eocd + 16)[0]
    names = []
    for _ in range(count):
        nlen, xlen, clen = struct.unpack_from("<HHH", data, pos + 28)
        names.append(data[pos + 46:pos + 46 + nlen].decode("utf-8"))
        pos += 46 + nlen + xlen + clen
    return names


def check_apk(path):
    names = raw_zip_names(path)
    bad = [n for n in names if "\\" in n]
    missing = REQUIRED_ENTRIES - set(names)
    if bad or missing:
        sys.exit(f"APK unvollständig – fehlend: {sorted(missing)}, ungültige Namen: {bad}")
    print(f"APK-Inhalt geprüft: {len(names)} Einträge, alle Pflichtdateien vorhanden")


def strip_method_parameters(cls):
    """Entfernt das Attribut MethodParameters aus einer .class-Datei.
    Es enthält nur Parameternamen für Reflexion; neuere Bibliotheken (z. B. BouncyCastle 1.8x) haben
    darin Einträge ohne Namen, an denen D8 aus build-tools 34 abstürzt."""
    u2 = lambda o: struct.unpack_from(">H", cls, o)[0]
    pos, count = 10, u2(8)
    utf8 = {}
    i = 1
    while i < count:  # Konstantenpool überspringen, UTF8-Einträge merken
        tag = cls[pos]
        if tag == 1:
            ln = u2(pos + 1)
            utf8[i] = cls[pos + 3:pos + 3 + ln]
            pos += 3 + ln
        elif tag in (5, 6):
            pos += 9
            i += 1
        elif tag in (3, 4, 9, 10, 11, 12, 17, 18):
            pos += 5
        elif tag == 15:
            pos += 4
        elif tag in (7, 8, 16, 19, 20):
            pos += 3
        else:
            raise ValueError(f"unbekannter Konstantentyp {tag}")
        i += 1
    if b"MethodParameters" not in utf8.values():
        return cls
    out = bytearray(cls[:pos])
    pos += 6
    pos += 2 + 2 * u2(pos)  # Interfaces
    out += cls[len(out):pos]

    def members(pos, out, strip):
        n = u2(pos)
        out += cls[pos:pos + 2]
        pos += 2
        for _ in range(n):
            out += cls[pos:pos + 6]
            pos += 6
            attrs, kept = u2(pos), []
            pos += 2
            for _ in range(attrs):
                ln = struct.unpack_from(">I", cls, pos + 2)[0]
                if not (strip and utf8.get(u2(pos)) == b"MethodParameters"):
                    kept.append(cls[pos:pos + 6 + ln])
                pos += 6 + ln
            out += struct.pack(">H", len(kept)) + b"".join(kept)
        return pos

    pos = members(pos, out, False)  # Felder
    pos = members(pos, out, True)   # Methoden
    out += cls[pos:]                # Klassen-Attribute
    return bytes(out)


def prepare_libs(libs, out_dir):
    """Bibliotheken für D8 aufbereiten: nur .class-Dateien, ohne MethodParameters."""
    result = []
    for jar in libs:
        target = os.path.join(out_dir, os.path.basename(jar))
        with zipfile.ZipFile(jar) as src, zipfile.ZipFile(target, "w", zipfile.ZIP_DEFLATED) as dst:
            for n in src.namelist():
                if n.endswith(".class") and not n.startswith("META-INF/"):
                    dst.writestr(n, strip_method_parameters(src.read(n)))
        result.append(target)
    return result


def trim_bouncycastle(jdeps, libs, out_dir):
    """Nur die BouncyCastle-Klassen behalten, die smbj (direkt oder indirekt) braucht.
    Die volle bcprov hat >5000 Klassen; D8 (build-tools 34) stürzt zudem an einigen ab."""
    bc = next(j for j in libs if os.path.basename(j).startswith("bcprov-"))
    smbj = next(j for j in libs if os.path.basename(j).startswith("smbj-"))
    res = subprocess.run([jdeps, "--multi-release", "base", "-verbose:class", "-filter:none", "-cp", bc, smbj, bc],
                         check=True, capture_output=True, text=True, encoding="utf-8", errors="replace")
    deps = {}
    for line in res.stdout.splitlines():
        m = re.match(r"\s+(\S+)\s+->\s+(\S+)", line)
        if m:
            deps.setdefault(m.group(1), set()).add(m.group(2))
    keep, todo = set(), [c for c in deps if c.startswith("com.hierynomus.")]
    while todo:
        for d in deps.get(todo.pop(), ()):
            if d.startswith("org.bouncycastle.") and d not in keep:
                keep.add(d)
                todo.append(d)
    trimmed = os.path.join(out_dir, "bcprov-trimmed.jar")
    with zipfile.ZipFile(bc) as src, zipfile.ZipFile(trimmed, "w", zipfile.ZIP_DEFLATED) as dst:
        for n in src.namelist():
            if n.endswith(".class") and not n.startswith("META-INF/") and n[:-6].replace("/", ".") in keep:
                dst.writestr(n, src.read(n))
    print(f"BouncyCastle gekürzt: {len(keep)} von {sum(c.startswith('org.bouncycastle.') for c in deps)} Klassen")
    return [trimmed if j == bc else j for j in libs]


def bundle_html():
    """index.html mit eingebettetem cwlm-reader.js und 3D-Viewer – eine einzige Datei, die ohne weitere Anfragen läuft."""
    html = open(os.path.join(WEB, "index.html"), encoding="utf-8").read()
    js = open(os.path.join(WEB, "cwlm-reader.js"), encoding="utf-8").read()
    js = re.sub(r"^export (?=(async )?function |const )", "", js, flags=re.M)
    if re.search(r"^\s*(import|export)\b", js, re.M) or "</script" in js.lower():
        sys.exit("cwlm-reader.js lässt sich nicht einbetten (import/export oder </script> gefunden)")
    reader = ('<script>\n// eingebettet aus cwlm-reader.js (build.py)\nwindow.CwlmReader = (() => {\n"use strict";\n'
              + js + "\nreturn { readCwlm, readListFile, FORMAT };\n})();\n</script>\n")
    # 3D-Viewer (three.js + viewer3d.js) als Text einbetten; index.html lädt sie als blob:-Module
    mods = {k: open(os.path.join(WEB, *f.split("/")), encoding="utf-8").read()
            for k, f in (("three", "vendor/three/three.bundle.js"), ("viewer", "viewer3d.js"))}
    reader += ("<script>\nwindow.__inlineModules = "
               + json.dumps(mods, ensure_ascii=False).replace("<", "\\u003c") + ";\n</script>\n")
    html, n = re.subn(r'<script>(\s*"use strict";)', lambda m: reader + "<script>" + m.group(1), html, count=1)
    if n != 1:
        sys.exit("Haupt-Script in index.html nicht gefunden")
    # Manifest/Icons braucht die App nicht – keine Verweise, also keine Anfragen
    return re.sub(r'\n?<link rel="(manifest|icon|apple-touch-icon)"[^>]*>', "", html)


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    base = os.path.join(os.environ.get("LOCALAPPDATA", ""), "cwlm-build")
    ap.add_argument("--tools", default=os.path.join(base, "x"))
    ap.add_argument("--keystore", default=os.path.join(base, "debug.keystore"))
    ap.add_argument("--libs", default=os.path.join(base, "dl", "libs"))
    args = ap.parse_args()

    libs = sorted(glob.glob(os.path.join(args.libs, "*.jar")))
    if not any(os.path.basename(j).startswith("smbj-") for j in libs):
        sys.exit(f"SMB-Bibliotheken fehlen in {args.libs}")

    jdk = sorted(glob.glob(os.path.join(args.tools, "jdk", "jdk-17*")))[-1]
    bt = os.path.join(args.tools, "bt", "android-14")
    android_jar = os.path.join(args.tools, "pf", "android-34", "android.jar")
    java, javac, keytool = (os.path.join(jdk, "bin", n + ".exe") for n in ("java", "javac", "keytool"))
    aapt2, zipalign = os.path.join(bt, "aapt2.exe"), os.path.join(bt, "zipalign.exe")
    d8_jar, apksigner_jar = os.path.join(bt, "lib", "d8.jar"), os.path.join(bt, "lib", "apksigner.jar")

    out = os.path.join(HERE, "build")
    shutil.rmtree(out, ignore_errors=True)
    for d in ("assets", "gen", "classes", "dex"):
        os.makedirs(os.path.join(out, d), exist_ok=True)

    # 1. Web-App als eine einzige Datei in die Assets.
    #    Bewusst ohne Unterordner: aapt2 schreibt unter Windows Unterordner mit "\" in die APK
    #    (assets/www\index.html) – Android findet die Datei dann nicht.
    with open(os.path.join(out, "assets", "index.html"), "w", encoding="utf-8", newline="\n") as f:
        f.write(bundle_html())

    # 2. Ressourcen kompilieren und mit Manifest + Assets zur APK verlinken
    res_zip = os.path.join(out, "res.zip")
    run([aapt2, "compile", "--dir", os.path.join(HERE, "res"), "-o", res_zip])
    unsigned = os.path.join(out, "unsigned.apk")
    run([aapt2, "link", "-o", unsigned, "-I", android_jar, "--manifest", os.path.join(HERE, "AndroidManifest.xml"),
         "-A", os.path.join(out, "assets"), "--java", os.path.join(out, "gen"), res_zip])

    # 3. Java kompilieren und in DEX umwandeln
    sources = glob.glob(os.path.join(HERE, "src", "**", "*.java"), recursive=True) + \
        glob.glob(os.path.join(out, "gen", "**", "*.java"), recursive=True)
    run([javac, "-encoding", "UTF-8", "-source", "8", "-target", "8", "-Xlint:-options",
         "-bootclasspath", android_jar, "-classpath", os.pathsep.join([os.path.join(bt, "core-lambda-stubs.jar")] + libs),
         "-d", os.path.join(out, "classes")] + sources)
    classes = glob.glob(os.path.join(out, "classes", "**", "*.class"), recursive=True)
    lib_dir = os.path.join(out, "libs")
    os.makedirs(lib_dir, exist_ok=True)
    dex_libs = prepare_libs(trim_bouncycastle(os.path.join(jdk, "bin", "jdeps.exe"), libs, out), lib_dir)
    # App-Klassen und Bibliotheken; bei vielen Methoden entstehen mehrere DEX-Dateien (classes2.dex …)
    run([java, "-cp", d8_jar, "com.android.tools.r8.D8", "--release", "--min-api", "28",
         "--lib", android_jar, "--output", os.path.join(out, "dex")] + classes + dex_libs)
    dex_files = sorted(f for f in os.listdir(os.path.join(out, "dex")) if f.endswith(".dex"))
    # mit aapt hinzufügen (nicht Python-zipfile), damit lokale und zentrale ZIP-Header übereinstimmen
    run([os.path.join(bt, "aapt.exe"), "add", unsigned] + dex_files, cwd=os.path.join(out, "dex"))

    # 4. Ausrichten und signieren
    aligned = os.path.join(out, "aligned.apk")
    run([zipalign, "-p", "-f", "4", unsigned, aligned])
    if not os.path.exists(args.keystore):
        run([keytool, "-genkeypair", "-keystore", args.keystore, "-storepass", "android", "-keypass", "android",
             "-alias", "androiddebugkey", "-keyalg", "RSA", "-keysize", "2048", "-validity", "10000",
             "-dname", "CN=Ruestcenter Listen Debug, O=Schaer Holzbau AG, C=CH"])
    apk = os.path.join(out, APK_NAME)
    run([java, "-jar", apksigner_jar, "sign", "--ks", args.keystore, "--ks-pass", "pass:android",
         "--key-pass", "pass:android", "--out", apk, aligned])
    run([java, "-jar", apksigner_jar, "verify", apk])
    check_apk(apk)
    print(f"\nFertig: {apk} ({os.path.getsize(apk) // 1024} KB)")


if __name__ == "__main__":
    try:
        main()
    except subprocess.CalledProcessError as e:
        sys.exit(f"Build fehlgeschlagen: {e}")
