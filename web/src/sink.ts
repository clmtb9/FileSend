export interface FileMeta {
  id: string;
  name: string;
  size: number;
  path: string;
}

export interface Receiver {
  open(f: FileMeta): Promise<void>;
  write(chunk: ArrayBuffer): Promise<void>;
  close(): Promise<void>;
  abort(): Promise<void>;
}

const w = window as any;

export const cleanPath = (p: string): string[] =>
  p
    .split('/')
    .map((s) => s.replace(/[<>:"\\|?*\x00-\x1f]/g, '_').trim())
    .filter((s) => s && s !== '.' && s !== '..');

// À appeler depuis un geste utilisateur (les sélecteurs de fichiers l'exigent).
// Écrit directement sur disque quand l'API File System Access existe (PC), sinon en mémoire.
export async function prepareReceiver(files: FileMeta[], auto = false): Promise<Receiver> {
  if (auto) return memoryReceiver();
  const single = files.length === 1 && !files[0].path.includes('/');
  if (single && w.showSaveFilePicker) {
    const handle = await w.showSaveFilePicker({ suggestedName: cleanPath(files[0].name).join('_') || 'fichier' });
    return fsReceiver(async () => handle);
  }
  if (!single && w.showDirectoryPicker) {
    const dir = await w.showDirectoryPicker({ mode: 'readwrite' });
    return fsReceiver(async (f) => {
      const parts = cleanPath(f.path);
      const name = parts.pop() || 'fichier';
      let d = dir;
      for (const p of parts) d = await d.getDirectoryHandle(p, { create: true });
      return d.getFileHandle(name, { create: true });
    });
  }
  return memoryReceiver();
}

function fsReceiver(getHandle: (f: FileMeta) => Promise<any>): Receiver {
  let ws: any;
  return {
    async open(f) {
      ws = await (await getHandle(f)).createWritable();
    },
    write: (c) => ws.write(c),
    async close() {
      await ws.close();
    },
    async abort() {
      try {
        await ws?.abort();
      } catch {}
    },
  };
}

function memoryReceiver(): Receiver {
  let chunks: ArrayBuffer[] = [];
  let name = 'fichier';
  return {
    async open(f) {
      chunks = [];
      name = cleanPath(f.path).join('_') || 'fichier';
    },
    async write(c) {
      chunks.push(c);
    },
    async close() {
      const url = URL.createObjectURL(new Blob(chunks));
      const a = document.createElement('a');
      a.href = url;
      a.download = name;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 60000);
      chunks = [];
    },
    async abort() {
      chunks = [];
    },
  };
}
