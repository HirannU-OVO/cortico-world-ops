/**
 * 原子落盘：先写同目录临时文件，再 rename 覆盖目标。
 *
 * 目的只有一个——写一半失败时，原文件还是原文件。`writeFileSync` 直接怼目标，
 * 磁盘满 / 权限 / 杀软扫描中途都会留下半截文件，而模型看到的是「写成功」。
 *
 * 跨平台细节：
 * - 临时文件放在**目标同目录**（不是 `os.tmpdir()`），rename 才是同分区操作，
 *   否则 POSIX 上跨设备 rename 会 `EXDEV` 失败、Windows 上跨卷 rename 也可能不生效；
 * - 写前 `fsync`，断电/崩溃时文件系统不会留下「长度对、内容全零」的空壳；
 * - POSIX 上覆盖已有文件时保留原权限位（`.sh` 的 `+x` 不能被抹掉），
 *   因为 `open(..., mode)` 会被 umask 削一遍，所以写完再 `chmod` 一次。
 */
import { chmodSync, closeSync, fsyncSync, openSync, renameSync, statSync, unlinkSync, writeSync } from 'node:fs';

export function atomicWriteFile(abs: string, content: string): void {
  const tmp = `${abs}.ops-tmp-${process.pid}-${Date.now().toString(36)}`;
  // 只在 POSIX 上关心权限位：Windows 没有可执行位，chmod 只会带来噪音。
  let mode: number | undefined;
  if (process.platform !== 'win32') {
    try {
      mode = statSync(abs).mode & 0o777;
    } catch {
      /* 目标还不存在：按 umask 默认权限走 */
    }
  }
  try {
    const fd = openSync(tmp, 'w');
    try {
      writeSync(fd, content, null, 'utf8');
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    if (mode !== undefined) chmodSync(tmp, mode);
    renameSync(tmp, abs);
  } catch (e) {
    try {
      unlinkSync(tmp);
    } catch {
      /* 临时文件可能压根没建成，清理失败不影响原文件 */
    }
    throw e;
  }
}
