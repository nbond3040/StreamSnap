#!/bin/sh
# Compiles LiveWay.kt and CaptionBook.kt with their checks and runs them, with the Kotlin compiler and OkHttp that a Gradle build of the app has left in ~/.gradle.
# run.sh [Matroska files]: with files, only the captions, and what is found in those files
cd "$(dirname "$0")" || exit 1
G="${GRADLE_USER_HOME:-$HOME/.gradle}/caches/modules-2/files-2.1"; OUT=$(mktemp -d); trap 'rm -rf "$OUT"' EXIT
jar() { find "$G" -name "$1" ! -name '*sources*' | sort | tail -1; }
LIB="$(jar 'okhttp-4.9.2.jar'):$(jar 'okio-jvm-2.9.0.jar'):$(jar 'kotlin-stdlib-2.1.20.jar')"
KC="$(jar 'kotlin-compiler-embeddable-2.1.20.jar'):$(jar 'kotlin-stdlib-2.1.20.jar'):$(jar 'kotlin-script-runtime-2.1.20.jar'):$(jar 'kotlin-reflect-1.6.10.jar'):$(jar 'kotlin-daemon-embeddable-2.1.20.jar'):$(jar 'trove4j-*.jar'):$(jar 'annotations-13.0.jar'):$(jar 'kotlinx-coroutines-core-jvm-1.6.4.jar')"
java -cp "$KC" org.jetbrains.kotlin.cli.jvm.K2JVMCompiler -no-stdlib -no-reflect -nowarn -cp "$LIB" -d "$OUT" ../LiveWay.kt ../CaptionBook.kt Check.kt CheckCaptions.kt || exit 1
java -cp "$OUT:$LIB" expo.modules.video.utils.CheckCaptionsKt "$@" || exit 1
[ $# -gt 0 ] || java -cp "$OUT:$LIB" expo.modules.video.CheckKt
