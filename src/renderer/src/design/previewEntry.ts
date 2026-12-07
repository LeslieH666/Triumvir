/**
 * preview.html 的入口。预览运行时位于 src/design-runtime，这里只做转发，
 * 让 preview.html 与 index.html 处在同一个 renderer 根目录下（dev 与 build 的路径一致）。
 * 主界面代码不要引用本文件或 design-runtime 的运行时代码（只能 import type）。
 */
import '../../../design-runtime/entry';
