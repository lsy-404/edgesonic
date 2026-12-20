// SPDX-License-Identifier: LicenseRef-AGPL-3.0-under-RS

export async function droppedFiles(data: DataTransfer): Promise<File[]> {
  const items = Array.from(data.items).filter(item => item.kind === "file");
  if (!items.length) return Array.from(data.files);

  // The drag data store is only readable during the synchronous drop event.
  const entries = items.map(item => item.webkitGetAsEntry?.() ?? item.getAsFile());
  const files: File[] = [];
  async function collect(entry: FileSystemEntry, parent: string): Promise<void> {
    if (entry.isFile) {
      const file = await new Promise<File>((resolve, reject) => (entry as FileSystemFileEntry).file(resolve, reject));
      if (parent) Object.defineProperty(file, "webkitRelativePath", { value: parent + file.name });
      files.push(file);
    } else if (entry.isDirectory) {
      const reader = (entry as FileSystemDirectoryEntry).createReader();
      for (;;) {
        const batch = await new Promise<FileSystemEntry[]>((resolve, reject) => reader.readEntries(resolve, reject));
        if (!batch.length) break;
        for (const child of batch) await collect(child, parent + entry.name + "/");
      }
    }
  }

  for (const entry of entries) {
    if (entry instanceof File) files.push(entry);
    else if (entry) await collect(entry, "");
  }
  return files;
}
