use std::path::{Path, PathBuf};
use std::sync::Mutex;

use super::artifacts::ArtifactStore;
use super::evaluations::Evaluations;
use crate::cli::RunResult;

/// 一个 MCP 连接看到的状态：工作区根、工作目录、artifact 与进程内保留的运行结果。
pub(crate) struct Session {
    root: PathBuf,
    work_dir: PathBuf,
    pub artifacts: ArtifactStore,
    pub evaluations: Evaluations,
    snapshot_max_total_bytes: u64,
    /// core 的结果仓按运行持有全部节点输出（点云、图像），一次运行就可能上百 MB。与桌面宿主同一口径
    /// （bridge/README.md「内存上界」：留着上一次完成的那份），只保留最近一次运行；更早的运行经快照查看。
    latest: Mutex<Option<RunResult>>,
}

impl Session {
    pub(crate) fn new(root: PathBuf, work_dir: PathBuf, snapshot_max_total_bytes: u64) -> Self {
        let artifacts = ArtifactStore::new(&work_dir);
        Session {
            evaluations: Evaluations::new(
                &work_dir,
                artifacts.clone(),
                work_dir.join("snapshots"),
                snapshot_max_total_bytes,
            ),
            artifacts,
            snapshot_max_total_bytes,
            root,
            work_dir,
            latest: Mutex::new(None),
        }
    }

    pub(crate) fn root(&self) -> &Path {
        &self.root
    }

    pub(crate) fn work_dir(&self) -> &Path {
        &self.work_dir
    }

    /// 工具参数里的路径：相对路径从工作区根解析，逃出去的拒绝（与 `HostConfig.workspace_root` 同一条规则）。
    pub(crate) fn resolve(&self, path: &str) -> Result<PathBuf, String> {
        crate::workspace::resolve_in(&self.root, path)
    }

    /// run_graph 的快照目录，每次运行一个 `<runId>/` 子目录。
    pub(crate) fn snapshots(&self) -> PathBuf {
        self.work_dir.join("snapshots")
    }

    pub(crate) fn snapshot_max_total_bytes(&self) -> u64 {
        self.snapshot_max_total_bytes
    }

    pub(crate) fn keep_run(&self, result: RunResult) {
        let previous = self
            .latest
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .replace(result);
        drop(previous);
    }

    /// 在进程内还留着的那次运行上做 `f`。期间结果仓不会被释放。
    pub(crate) fn with_run<T>(&self, run_id: &str, f: impl FnOnce() -> T) -> Option<T> {
        let latest = self.latest.lock().unwrap_or_else(|e| e.into_inner());
        latest
            .as_ref()
            .filter(|r| r.run_id() == run_id)
            .map(|_| f())
    }
}

/// `LYFLOW_WORK_DIR`，默认 `%LOCALAPPDATA%/lyflow/work`；没有 `LOCALAPPDATA` 时用用户主目录下的 `lyflow/work`。
pub(crate) fn work_dir_from_env() -> PathBuf {
    let var = |name: &str| {
        std::env::var(name)
            .ok()
            .map(|v| v.trim().to_string())
            .filter(|v| !v.is_empty())
    };
    let dir = var("LYFLOW_WORK_DIR")
        .map(PathBuf::from)
        .unwrap_or_else(|| {
            let base = var("LOCALAPPDATA")
                .or_else(|| var("USERPROFILE"))
                .or_else(|| var("HOME"))
                .unwrap_or_else(|| ".".to_string());
            Path::new(&base).join("lyflow").join("work")
        });
    std::path::absolute(&dir).unwrap_or(dir)
}

/// runId 与 artifactId 都是 ULID：26 个字母数字。拼进路径之前先查，免得 `..` 之类逃出工作目录。
pub(crate) fn is_id(s: &str) -> bool {
    s.len() == 26 && s.bytes().all(|b| b.is_ascii_alphanumeric())
}
