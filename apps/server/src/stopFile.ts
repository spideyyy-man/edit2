import fs from 'node:fs';

/**
 * Windows cannot ask a program without a window to close, so STOP_EDIT2.bat leaves this process's id in a file. `close`
 * then puts running work back in the queue and closes the database; removing the file afterwards tells the launcher.
 * A file with another number is left from an earlier run: it is removed and stops nothing.
 */
export function watchStopFile(file: string, close: () => Promise<void>, pid = process.pid, everyMs = 1000): NodeJS.Timeout {
  const timer = setInterval(() => {
    let asked: string;
    try { asked = fs.readFileSync(file, 'utf8').trim(); } catch { return; }
    if (!asked) return; // still being written
    if (asked !== String(pid)) return fs.rmSync(file, { force: true });
    clearInterval(timer);
    void close().catch((e) => console.error('closing:', e)).finally(() => fs.rmSync(file, { force: true }));
  }, everyMs);
  return timer;
}
