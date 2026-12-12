export interface FileTrashItem {
  id: string;
  path: string;
  kind: "file" | "folder";
  fileCount: number;
  deletedAt: number;
  purging: boolean;
}

export const fileTrashMessages = {
  en: {
    fileTrash: {
      title: "Trash",
      move: "Move to trash",
      moveFile: "Move “{name}” to the trash?",
      moveFolder: "Move “{name}” and its contents to the trash?",
      moveSelection: "Move the {n} selected items to the trash?",
      moved: "Moved to trash",
      moveError: "Could not move this item to the trash.",
      changed: "A file or folder changed. Refresh the folder and try again.",
      empty: "The trash is empty.",
      loadError: "Could not load the trash.",
      loadMore: "Load more",
      fileCount: "1 file | {n} files",
      restore: "Restore",
      restored: "Restored to the original path.",
      restoreConflict: "The original path is in use. Move the current file or folder and retry.",
      restoreError: "Could not restore this item.",
      itemMissing: "This item is no longer in the trash.",
      purge: "Delete permanently",
      purgeConfirm: "Permanently delete “{path}”? Recovery will be unavailable once deletion starts.",
      purgeError: "Permanent deletion could not finish. You can retry from the trash.",
      purgePending: "Permanent deletion started",
      purgeRetry: "Retry deletion",
      purged: "Permanently deleted.",
    },
  },
  "zh-CN": {
    fileTrash: {
      title: "回收站",
      move: "移入回收站",
      moveFile: "将「{name}」移入回收站？",
      moveFolder: "将「{name}」及其内容移入回收站？",
      moveSelection: "将选中的 {n} 项移入回收站？",
      moved: "已移入回收站",
      moveError: "无法将此项移入回收站。",
      changed: "有文件或文件夹发生变化。请刷新目录后重试。",
      empty: "回收站为空。",
      loadError: "无法加载回收站。",
      loadMore: "加载更多",
      fileCount: "{n} 个文件",
      restore: "恢复",
      restored: "已恢复到原路径。",
      restoreConflict: "原路径已被占用。请移开现有文件或文件夹后重试。",
      restoreError: "无法恢复此项。",
      itemMissing: "该项目已移出回收站。",
      purge: "彻底删除",
      purgeConfirm: "彻底删除「{path}」？删除开始后将无法恢复。",
      purgeError: "彻底删除未完成。可以从回收站重试。",
      purgePending: "已开始彻底删除",
      purgeRetry: "重试删除",
      purged: "已彻底删除。",
    },
  },
};
