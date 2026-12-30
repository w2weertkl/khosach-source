# proguard is used to shrink and optimize dependencies.
-dontobfuscate
-keep class org.koreader.launcher.** { *; }
# libvlc (phát media) — giữ toàn bộ vì dùng JNI/reflection
-keep class org.videolan.libvlc.** { *; }
-keep interface org.videolan.libvlc.** { *; }
-dontwarn org.videolan.libvlc.**
-dontwarn org.tukaani.xz.LZMAInputStream

# keep kotlin.Metadata annotations
-keepattributes RuntimeVisibleAnnotations
-keep class kotlin.Metadata { *; }

# preserve the line number information for debugging stack traces.
-keepattributes SourceFile,LineNumberTable
