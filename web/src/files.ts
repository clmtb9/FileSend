export interface Item {
  file: File;
  path: string;
}

export const fromFileList = (list: FileList | null): Item[] =>
  [...(list || [])].map((file) => ({ file, path: (file as any).webkitRelativePath || file.name }));

// Parcourt récursivement les dossiers déposés (glisser-déposer).
export async function fromDrop(dt: DataTransfer): Promise<Item[]> {
  const entries = [...dt.items].map((i) => i.webkitGetAsEntry?.()).filter(Boolean) as FileSystemEntry[];
  if (!entries.length) return fromFileList(dt.files);
  const out: Item[] = [];
  const walk = async (e: FileSystemEntry, prefix: string) => {
    if (e.isFile) {
      const file = await new Promise<File>((res, rej) => (e as FileSystemFileEntry).file(res, rej));
      out.push({ file, path: prefix + e.name });
    } else if (e.isDirectory) {
      const reader = (e as FileSystemDirectoryEntry).createReader();
      for (;;) {
        const batch = await new Promise<FileSystemEntry[]>((res, rej) => reader.readEntries(res, rej));
        if (!batch.length) break;
        for (const c of batch) await walk(c, prefix + e.name + '/');
      }
    }
  };
  for (const e of entries) await walk(e, '');
  return out;
}
