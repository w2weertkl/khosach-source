package org.koreader.launcher.extensions

import android.content.ContentResolver
import android.content.Context
import android.net.Uri
import android.os.Build
import android.provider.DocumentsContract
import android.provider.MediaStore
import android.system.Os
import android.util.Log
import java.io.File
import java.io.FileNotFoundException
import java.io.FileOutputStream
import java.io.IOException

private const val TAG = "UriHandler"

/* ===== E2b.3b — SAF tree home sách (elite, API>=30) =====
 * Mọi đường dẫn THẬT dưới tree được mở bằng fd SAF rồi "che" bằng symlink có
 * đuôi trong cacheDir trỏ tới /proc/self/fd/N → native (mupdf/cre) fopen được,
 * trong khi self.file của KOReader vẫn là đường dẫn ảo (UI/cache key không đổi).
 * FD giữ sống trong `safFds` suốt đời process → symlink không bao giờ chết giữa chừng. */
private const val SPIKE_TAG = "E2b3b-SPIKE"

private class SafEntry(val pfd: android.os.ParcelFileDescriptor?, val link: String)
private const val SAF_FD_MAX = 256
private val safFds = java.util.LinkedHashMap<String, SafEntry>()
/* fd cho content:// nhận từ app khác (ACTION_VIEW) — cũng giữ sống. */
private val contentFds = java.util.LinkedHashMap<String, SafEntry>()

/* Tree URI do MainActivity ghi nhận (cũng tự khôi phục từ persistedUriPermissions). */
var spikeTreeUri: Uri? = null

fun spikeFindTree(context: Context): Uri? {
    spikeTreeUri?.let { return it }
    try {
        for (p in context.contentResolver.persistedUriPermissions) {
            val u = p.uri
            val path = u.path
            if (p.isReadPermission && u.authority != null && path != null && path.contains("/tree/")) {
                spikeTreeUri = u
                return u
            }
        }
    } catch (e: Exception) {
        Log.e(SPIKE_TAG, "persisted scan fail: $e")
    }
    return null
}

/* docId "primary:ebooks" (hoặc "<uuid>:<rel>") → đường dẫn thật của tree root. */
private fun spikeTreeRoot(tree: Uri): String? {
    val docId = android.provider.DocumentsContract.getTreeDocumentId(tree)
    val i = docId.indexOf(':')
    if (i < 0) return null
    val vol = docId.substring(0, i)
    val rel = docId.substring(i + 1)
    val base = if (vol == "primary") android.os.Environment.getExternalStorageDirectory().absolutePath
        else "/storage/$vol"
    return if (rel.isEmpty()) base else "$base/$rel"
}

/* Mở SAF cho `canon` (đã nằm trong tree) → copy vào cacheDir, trả path có đuôi. */
private fun safOpen(context: Context, canon: String, root: String, tree: Uri): SafEntry? {
    safFds[canon]?.let { if (File(it.link).exists()) return it }
    val treeDoc = android.provider.DocumentsContract.getTreeDocumentId(tree)
    val docId = "$treeDoc/${canon.substring(root.length + 1)}"
    val docUri = android.provider.DocumentsContract.buildDocumentUriUsingTree(tree, docId)
    val pfd = context.contentResolver.openFileDescriptor(docUri, "r") ?: run {
        Log.e(SPIKE_TAG, "openFileDescriptor NULL cho $docUri")
        return null
    }
    val fd = pfd.fd
    val name = File(canon).name
    val ext = if (name.contains('.')) name.substringAfterLast('.') else "epub"
    // Tên link ỔN ĐỊNH theo path ảo (không theo số fd) → cache key/sidecar không đổi giữa các lần chạy.
    val link = File(context.cacheDir, "saf-" + Integer.toHexString(canon.hashCode()) + "." + ext)
    link.delete()
    // E5.3: copy thật vào cache thay vì symlink /proc/self/fd/N (CRE trên
    // Android 16 không đọc được symlink này). Copy xong đóng pfd — cache file
    // là nguồn đọc duy nhất (kể cả tiến trình con sau fork).
    try {
        val input = context.contentResolver.openInputStream(docUri)
            ?: throw IOException("openInputStream NULL cho $docUri")
        input.use { source ->
            link.outputStream().use { output -> source.copyTo(output) }
        }
        Log.i(SPIKE_TAG, "saf-copy bytes=${link.length()} -> ${link.absolutePath}")
    } catch (e: Exception) {
        Log.e(SPIKE_TAG, "saf-copy FAIL: $e")
        try { pfd.close() } catch (_: Exception) {}
        return null
    }
    try { pfd.close() } catch (_: Exception) {}
    val entry = SafEntry(null, link.absolutePath)
    safFds[canon] = entry
    // Giới hạn số entry map (cache file do Android tự trim); evict entry cũ.
    // File cache đã copy vẫn còn trên đĩa → lần gọi sau mở lại/copy lại nếu bị xoá.
    while (safFds.size > SAF_FD_MAX) {
        val it = safFds.entries.iterator()
        val eldest = it.next()
        it.remove()
        try {
            eldest.value.pfd?.close()
        } catch (e: Exception) {
            Log.w(SPIKE_TAG, "saf-evict close fail: $e")
        }
        Log.i(SPIKE_TAG, "saf-evict fd của ${eldest.key}")
    }
    // Bằng chứng §8.5: đường dẫn THẬT có còn đọc được không khi appops storage = deny.
    var pathRead = false
    var err = "n/a"
    try {
        File(canon).inputStream().use { it.read() }
        pathRead = true
    } catch (e: Exception) {
        err = e.toString()
    }
    Log.i(SPIKE_TAG, "saf-open fd=$fd docId=$docId link=${entry.link} " +
        "pathRead=$pathRead err=$err")
    try {
        Log.i(SPIKE_TAG, "saf-check link=${entry.link} exists=${File(entry.link).exists()} " +
            "len=${File(entry.link).length()}")
    } catch (e: Exception) {
        Log.e(SPIKE_TAG, "saf-check FAIL: $e")
    }
    return entry
}

/* Đường dẫn cho NATIVE mở (Bước 3). Trả null = không áp dụng → caller giữ hành vi cũ. */
fun safNativePath(context: Context, path: String): String? {
    if (org.koreader.launcher.MainApp.FLAVOR != "elite") return null
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.R) return null // API<30: đọc path trực tiếp
    val tree = spikeFindTree(context) ?: return null
    return try {
        val canon = File(path).canonicalPath
        val root = spikeTreeRoot(tree) ?: return null
        if (!canon.startsWith("$root/")) return null
        val entry = safOpen(context, canon, root, tree)
        Log.i(SPIKE_TAG, "safNativePath in=$path canon=$canon root=$root -> ${entry?.link}")
        entry?.link
    } catch (e: Exception) {
        Log.e(SPIKE_TAG, "safNativePath($path): $e")
        null
    }
}

/* ===== E5.4 — GHI vào SAF tree (elite) =====
 * Tải sách luôn về tmp sandbox; bước lưu vào tree dùng 3 bridge dưới.
 * Quy ước trả về: 0 = path ngoài tree (caller fallback io/lfs), 1 = OK, -1 = lỗi. */

private fun eliteTreeFor(context: Context, path: String): Triple<Uri, String, String>? {
    if (org.koreader.launcher.MainApp.FLAVOR != "elite") return null
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.R) return null
    val tree = spikeFindTree(context) ?: return null
    val root = spikeTreeRoot(tree) ?: return null
    val canon = try { File(path).canonicalPath } catch (e: Exception) { return null }
    if (canon != root && !canon.startsWith("$root/")) return null
    return Triple(tree, root, canon)
}

private fun mimeForName(name: String): String = when (name.substringAfterLast('.', "").lowercase()) {
    "epub" -> "application/epub+zip"
    "pdf"  -> "application/pdf"
    "mobi" -> "application/x-mobipocket-ebook"
    "azw3" -> "application/vnd.amazon.ebook"
    "fb2"  -> "application/x-fictionbook+xml"
    "txt"  -> "text/plain"
    else   -> "application/octet-stream"
}

private fun findChildUri(context: Context, tree: Uri, parentId: String, name: String): Uri? {
    val children = DocumentsContract.buildChildDocumentsUriUsingTree(tree, parentId)
    try {
        context.contentResolver.query(children, arrayOf(
            DocumentsContract.Document.COLUMN_DOCUMENT_ID,
            DocumentsContract.Document.COLUMN_DISPLAY_NAME), null, null, null)?.use { c ->
            while (c.moveToNext()) {
                if (c.getString(1) == name) {
                    return DocumentsContract.buildDocumentUriUsingTree(tree, c.getString(0))
                }
            }
        }
    } catch (e: Exception) {
        Log.w(SPIKE_TAG, "saf-find-child FAIL($name): $e")
    }
    return null
}

/** Copy 1 file sandbox → SAF tree. 0 = ngoài tree, 1 = OK, -1 = lỗi. */
fun safWriteFile(context: Context, srcPath: String, destPath: String): Int {
    val (tree, root, canon) = eliteTreeFor(context, destPath) ?: return 0
    val treeDoc = DocumentsContract.getTreeDocumentId(tree)
    val rel = canon.substring(root.length).trimStart('/')
    if (rel.isEmpty()) return -1
    val name = rel.substringAfterLast('/')
    val parentRel = rel.substringBeforeLast('/', "")
    val parentId = if (parentRel.isEmpty()) treeDoc else "$treeDoc/$parentRel"
    val parentUri = DocumentsContract.buildDocumentUriUsingTree(tree, parentId)
    val resolver = context.contentResolver
    var destUri: Uri? = try {
        DocumentsContract.createDocument(resolver, parentUri, mimeForName(name), name)
    } catch (e: Exception) {
        Log.w(SPIKE_TAG, "saf-write createDocument fallback ($name): $e")
        null
    }
    if (destUri == null) {
        Log.i(SPIKE_TAG, "saf-write createDocument NULL, fallback URI tay ($destPath)")
        destUri = DocumentsContract.buildDocumentUriUsingTree(tree, "$treeDoc/$rel")
    }
    val target = destUri ?: return -1
    val out = try {
        resolver.openOutputStream(target, "wt") ?: resolver.openOutputStream(target, "w")
    } catch (e: Exception) {
        Log.e(SPIKE_TAG, "saf-write openOutputStream FAIL ($destPath): $e")
        null
    }
    if (out == null) {
        Log.e(SPIKE_TAG, "saf-write openOutputStream NULL ($destPath target=$target)")
        return -1
    }
    return try {
        File(srcPath).inputStream().use { input ->
            out.use { o ->
                val buf = ByteArray(1 shl 20)
                while (true) {
                    val n = input.read(buf)
                    if (n < 0) break
                    o.write(buf, 0, n)
                }
            }
        }
        Log.i(SPIKE_TAG, "saf-write bytes=${File(srcPath).length()} -> $destPath")
        1
    } catch (e: Exception) {
        Log.e(SPIKE_TAG, "saf-write FAIL ($destPath): $e")
        try { DocumentsContract.deleteDocument(resolver, target) } catch (_: Exception) {}
        -1
    }
}

/** Tạo thư mục (đệ quy) trong SAF tree. 0 = ngoài tree, 1 = OK, -1 = lỗi. */
fun safMkdir(context: Context, path: String): Int {
    val (tree, root, canon) = eliteTreeFor(context, path) ?: return 0
    val treeDoc = DocumentsContract.getTreeDocumentId(tree)
    val rel = canon.substring(root.length).trimStart('/')
    if (rel.isEmpty()) return 1
    var curId = treeDoc
    for (part in rel.split('/')) {
        if (part.isEmpty()) continue
        val found = findChildUri(context, tree, curId, part)
        if (found != null) {
            curId = DocumentsContract.getDocumentId(found)
            continue
        }
        val parentUri = DocumentsContract.buildDocumentUriUsingTree(tree, curId)
        val created = try {
            DocumentsContract.createDocument(context.contentResolver, parentUri,
                DocumentsContract.Document.MIME_TYPE_DIR, part)
        } catch (e: Exception) {
            Log.w(SPIKE_TAG, "saf-mkdir create ($part): $e")
            null
        }
        if (created == null) {
            val again = findChildUri(context, tree, curId, part) ?: return -1
            curId = DocumentsContract.getDocumentId(again)
        } else {
            curId = DocumentsContract.getDocumentId(created)
        }
    }
    Log.i(SPIKE_TAG, "saf-mkdir OK -> $path")
    return 1
}

/** Xoá file/thư mục trong SAF tree. 0 = ngoài tree, 1 = OK, -1 = lỗi. */
fun safDelete(context: Context, path: String): Int {
    val (tree, root, canon) = eliteTreeFor(context, path) ?: return 0
    val rel = canon.substring(root.length).trimStart('/')
    if (rel.isEmpty()) return -1 // không bao giờ xoá root tree
    val id = DocumentsContract.getTreeDocumentId(tree) + "/" + rel
    val uri = DocumentsContract.buildDocumentUriUsingTree(tree, id)
    return try {
        val ok = DocumentsContract.deleteDocument(context.contentResolver, uri)
        Log.i(SPIKE_TAG, "saf-delete ok=$ok -> $path")
        if (ok) 1 else 0
    } catch (e: Exception) {
        Log.e(SPIKE_TAG, "saf-delete FAIL ($path): $e")
        -1
    }
}

/** Đổi tên file/thư mục TRONG CÙNG thư mục của SAF tree (việc #5).
 * 0 = ngoài tree, 1 = OK, -1 = lỗi/từ chối. newName chỉ là tên (không chứa '/').
 * KHÔNG đổi tên root — chống lọt root/traversal. Document lồng nhau vẫn rename
 * được (renameDocument nhận mọi document URI — chỉ cần cùng tree). */
fun safRename(context: Context, path: String, newName: String): Int {
    val (tree, root, canon) = eliteTreeFor(context, path) ?: return 0
    val rel = canon.substring(root.length).trimStart('/')
    if (rel.isEmpty()) return -1 // không đổi tên root tree
    if (newName.isEmpty() || newName.contains('/') || newName == "." || newName == "..") return -1
    val id = DocumentsContract.getTreeDocumentId(tree) + "/" + rel
    val uri = DocumentsContract.buildDocumentUriUsingTree(tree, id)
    return try {
        val out = DocumentsContract.renameDocument(context.contentResolver, uri, newName)
        Log.i(SPIKE_TAG, "saf-rename -> $newName uri=$out")
        if (out != null) 1 else -1
    } catch (e: Exception) {
        Log.e(SPIKE_TAG, "saf-rename FAIL ($path -> $newName): $e")
        -1
    }
}

/* Liệt kê thư mục trong tree (Bước 4). Trả "" = trống, null = không áp dụng.
 * Mỗi dòng: "D\ttên" (thư mục) hoặc "F\ttên\tsize\tmtime(ms)". */
fun safListDir(context: Context, path: String): String? {
    if (org.koreader.launcher.MainApp.FLAVOR != "elite") return null
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.R) return null
    val tree = spikeFindTree(context)
    if (tree == null) {
        Log.i(SPIKE_TAG, "safListDir: no tree (path=$path)")
        return null
    }
    return try {
        val canon = File(path).canonicalPath
        val root = spikeTreeRoot(tree)
        if (root == null) {
            Log.i(SPIKE_TAG, "safListDir: root=null tree=$tree")
            return null
        }
        val docId = when {
            canon == root -> android.provider.DocumentsContract.getTreeDocumentId(tree)
            canon.startsWith("$root/") ->
                android.provider.DocumentsContract.getTreeDocumentId(tree) + "/" +
                    canon.substring(root.length + 1)
            else -> {
                Log.i(SPIKE_TAG, "safListDir: outside tree canon=$canon root=$root")
                return null
            }
        }
        val children = android.provider.DocumentsContract.buildChildDocumentsUriUsingTree(tree, docId)
        val sb = StringBuilder()
        context.contentResolver.query(children, arrayOf(
            android.provider.DocumentsContract.Document.COLUMN_DISPLAY_NAME,
            android.provider.DocumentsContract.Document.COLUMN_MIME_TYPE,
            android.provider.DocumentsContract.Document.COLUMN_SIZE,
            android.provider.DocumentsContract.Document.COLUMN_LAST_MODIFIED
        ), null, null, null)?.use { c ->
            while (c.moveToNext()) {
                val name = c.getString(0) ?: continue
                val isDir = c.getString(1) == android.provider.DocumentsContract.Document.MIME_TYPE_DIR
                val size = if (c.isNull(2)) -1L else c.getLong(2)
                val mtime = if (c.isNull(3)) -1L else c.getLong(3)
                sb.append(if (isDir) 'D' else 'F').append('\t').append(name)
                    .append('\t').append(size).append('\t').append(mtime).append('\n')
            }
        }
        Log.i(SPIKE_TAG, "safListDir: path=$path docId=$docId bytes=${sb.length}")
        sb.toString()
    } catch (e: Exception) {
        Log.e(SPIKE_TAG, "safListDir($path): $e")
        null
    }
}

/* Đường dẫn ẢO của tree home sách đã cấp ("" = chưa có grant / không phải elite).
 * Lua dùng để set home_dir = đường dẫn ảo của tree (PHIEU §3.1). */
fun safTreeRoot(context: Context): String {
    if (org.koreader.launcher.MainApp.FLAVOR != "elite") return ""
    val tree = spikeFindTree(context) ?: return ""
    return spikeTreeRoot(tree) ?: ""
}

fun Uri.absolutePath(context: Context): String? {
    return when (this.scheme) {
        ContentResolver.SCHEME_FILE -> pathFromFile(this, context)
        ContentResolver.SCHEME_CONTENT -> pathFromContent(this, context)
        else -> null
    }
}

fun Uri.toFile(context: Context, path: String): String? {
    if (this.scheme != ContentResolver.SCHEME_CONTENT) {
        Log.e(TAG, "unsupported scheme")
        return null
    }

    this.authority ?: return null
    val nameColumn = arrayOf(MediaStore.MediaColumns.DISPLAY_NAME)
    val contentResolver = context.contentResolver
    val name: String? = contentResolver.query(this, nameColumn,
        null, null, null)?.use {
        it.moveToFirst()
        it.getString(it.getColumnIndex(nameColumn[0]))
    }

    name ?: return null

    return context.contentResolver.openInputStream(this)?.use {
        try {
            val file = File(path, name)
            FileOutputStream(file).use { target ->
                val buffer = ByteArray(8 * 1024)
                var len = it.read(buffer)
                while (len != -1) {
                    target.write(buffer, 0, len)
                    len = it.read(buffer)
                }
            }
            file.absolutePath
        } catch (e: IOException) {
            e.printStackTrace()
            null
        }
    }
}

private fun pathFromFile(uri: Uri, context: Context): String? {
    val p = uri.path
    if (p == null) {
        return null
    }
    /* E2b.3b: path nằm trong tree SAF đã cấp → trả symlink trỏ tới fd SAF
     * (đường dẫn thật có thể bị từ chối khi không còn quyền All-files). */
    val native = safNativePath(context, p)
    if (native != null) {
        Log.i(TAG, "Found SAF file-> $p => $native")
        return native
    }
    Log.i(TAG, "Found local file-> $p")
    return File(p).absolutePath
}

private fun pathFromImportedFile(uri: Uri, context: Context, reason: String): String? {
    return context.getExternalFilesDir(null)?.let { path ->
        val result = uri.toFile(context, path.absolutePath)
        Log.i(TAG, "[$reason]: imported to $result")
        result
    }
}

private fun pathFromContent(uri: Uri, context: Context): String? {
    /* E2b.3b: content:// từ app khác → mở fd (giữ sống) rồi trả symlink có ĐUÔI
     * (DocumentRegistry nhận diện loại file theo đuôi — /proc/self/fd/N không có
     * đuôi sẽ rơi về fallback provider "txt"). */
    if (org.koreader.launcher.MainApp.FLAVOR == "elite") {
        try {
            val key = uri.toString()
            contentFds[key]?.let { if (File(it.link).exists()) return it.link }
            val pfd = context.contentResolver.openFileDescriptor(uri, "r")
            if (pfd != null) {
                val fd = pfd.fd
                val seg = uri.lastPathSegment ?: "file.epub"
                val name = seg.substringAfterLast('/')
                val ext = if (name.contains('.')) name.substringAfterLast('.') else "epub"
                val link = File(context.cacheDir,
                    "saf-c-" + Integer.toHexString(key.hashCode()) + "." + ext)
                link.delete()
                // E5.3: copy thật (CRE Android 16 không đọc được symlink /proc/self/fd/N).
                try {
                    val input = context.contentResolver.openInputStream(uri)
                        ?: throw IOException("openInputStream NULL cho $uri")
                    input.use { source ->
                        link.outputStream().use { output -> source.copyTo(output) }
                    }
                    Log.i(SPIKE_TAG, "content-copy bytes=${link.length()} -> ${link.absolutePath}")
                } catch (e: Exception) {
                    Log.e(SPIKE_TAG, "content-copy FAIL: $e")
                    try { pfd.close() } catch (_: Exception) {}
                    return null
                }
                try { pfd.close() } catch (_: Exception) {}
                val entry = SafEntry(null, link.absolutePath)
                contentFds[key] = entry
                Log.i(SPIKE_TAG, "content-fd fd=$fd link=${entry.link} uri=$uri")
                return entry.link
            }
            Log.e(SPIKE_TAG, "openFileDescriptor trả null cho $uri")
        } catch (e: Exception) {
            Log.e(SPIKE_TAG, "content-fd that bai cho $uri: $e")
        }
    }
    val path = uri.authority?.let { _ ->
        Log.i(TAG,"Found content, trying to guess its path")
        try {
            context.contentResolver.openFileDescriptor(uri, "r")?.use { parcel ->
                try {
                    val file = File("/proc/self/fd/" + parcel.fd)
                    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.LOLLIPOP) {
                        Os.readlink(file.absolutePath)
                    } else {
                        file.canonicalPath
                    }
                } catch (e: IOException) {
                    null
                } catch (e: Exception) {
                    null
                }
            }
        } catch (e: FileNotFoundException) {
            e.printStackTrace()
            null
        }
    }

    return path?.let { p ->
        if (p.startsWith("/data") or p.contains("/Android/data")) {
            pathFromImportedFile(uri, context, "Non readable file")
        } else {
            Log.i(TAG, "Guessed path -> $p")
            p
        }
    }?: run {
        pathFromImportedFile(uri, context, "Not a local file")
    }
}
