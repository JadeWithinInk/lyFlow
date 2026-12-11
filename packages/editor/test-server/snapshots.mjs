import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

const error = (message, status = 404) => Object.assign(new Error(message), { status });
export function snapshotStore(workDir) {
  const requestedRoot = path.join(workDir, 'snapshots');
  fs.mkdirSync(requestedRoot, { recursive: true });
  const root = fs.realpathSync(requestedRoot);
  const maxTotalBytes = Number(process.env.LYFLOW_SNAPSHOT_MAX_TOTAL_BYTES ?? 10737418240);
  const retentionDays = Number(process.env.LYFLOW_SNAPSHOT_RETENTION_DAYS ?? 0);
  if (
    !Number.isSafeInteger(maxTotalBytes) ||
    maxTotalBytes < 0 ||
    !Number.isFinite(retentionDays) ||
    retentionDays < 0
  )
    throw error('Invalid snapshot storage limits', 500);
  function safeFile(dir, name) {
    const relative = path.relative(root, dir);
    if (
      !relative ||
      relative.startsWith('..') ||
      path.isAbsolute(relative) ||
      path.dirname(relative) !== '.'
    )
      throw error('Invalid snapshot directory', 403);
    if (fs.lstatSync(dir).isSymbolicLink())
      throw error('Snapshot directory links are not allowed', 403);
    const resolvedDir = fs.realpathSync(dir);
    if (path.relative(root, resolvedDir) !== relative)
      throw error('Snapshot directory escapes storage', 403);
    const file = path.join(resolvedDir, name);
    if (fs.lstatSync(file).isSymbolicLink())
      throw error('Snapshot file links are not allowed', 403);
    const resolvedFile = fs.realpathSync(file);
    if (path.dirname(resolvedFile) !== resolvedDir)
      throw error('Snapshot file escapes storage', 403);
    return resolvedFile;
  }
  function directory(id) {
    if (!/^[A-Za-z0-9_-]+$/.test(id)) throw error('Invalid snapshot id', 400);
    return path.join(root, id);
  }
  function read(id) {
    const dir = directory(id);
    try {
      return {
        dir,
        manifest: JSON.parse(fs.readFileSync(safeFile(dir, 'snapshot.json'), 'utf8')),
      };
    } catch (e) {
      if (e.code === 'ENOENT') throw error(`Snapshot unavailable: ${id}`);
      throw e;
    }
  }
  return {
    prepare() {
      const dir = path.join(root, `pending-${randomUUID()}`);
      const argv = ['--snapshot-dir', dir, '--snapshot-max-total-bytes', String(maxTotalBytes)];
      if (retentionDays > 0) argv.push('--snapshot-retention-days', String(retentionDays));
      return { dir, argv };
    },
    finish(pending, runId) {
      if (!fs.existsSync(path.join(pending.dir, 'snapshot.json'))) return false;
      const manifest = JSON.parse(fs.readFileSync(safeFile(pending.dir, 'snapshot.json'), 'utf8'));
      if (manifest.runId !== runId || manifest.snapshotId !== runId)
        throw error('Snapshot identity mismatch', 500);
      const dest = directory(runId);
      if (fs.existsSync(dest)) throw error('Snapshot already exists', 409);
      fs.renameSync(pending.dir, dest);
      return true;
    },
    output(id, nodeId, port, type) {
      const { dir, manifest } = read(id);
      const output = manifest.outputs.find((o) => o.nodeId === nodeId && o.port === port);
      if (!output || output.missing || !output.file)
        throw error(
          `Output not captured: ${nodeId}:${port} (${output?.missing ?? 'output_unavailable'})`,
          410,
        );
      if (output.type !== type) throw error(`Expected ${type}, got ${output.type}`, 400);
      if (path.basename(output.file) !== output.file) throw error('Invalid snapshot file', 500);
      return safeFile(dir, output.file);
    },
  };
}
