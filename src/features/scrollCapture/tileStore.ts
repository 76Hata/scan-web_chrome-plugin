/// <reference lib="dom.asynciterable" />

const ROOT_NAME = 'scanweb-scroll-capture-v7';
const STORAGE_LOCK = ROOT_NAME + ':storage';
const MAX_STORED_BYTES = 512 * 1024 * 1024;
const SESSION_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const TILE_NAME = /^(0|[1-9][0-9]*)\.png$/;
const ownerLock = (id: string) => ROOT_NAME + ':owner:' + id;

export type TileStore = {
  write(index: number, blob: Blob): Promise<string>;
  read(key: string): Promise<File>;
  dispose(): Promise<void>;
};

/**
 * Keeps the owner lock until the store is disposed or the browser destroys its document.
 * Nonblocking lock requests let cleanup skip another tab's live results.
 */
function claimOwner(locks: LockManager, id: string): Promise<() => Promise<void>> {
  let releaseOwner!: () => void;
  const lifetime = new Promise<void>((resolve) => {
    releaseOwner = resolve;
  });
  return new Promise((resolve, reject) => {
    const claim = locks.request(ownerLock(id), async () => {
      resolve(async () => {
        releaseOwner();
        await claim;
      });
      await lifetime;
    });
    void claim.catch(reject);
  });
}

async function removeOrphans(root: FileSystemDirectoryHandle, locks: LockManager) {
  for await (const [name, handle] of root.entries()) {
    if (handle.kind !== 'directory' || !SESSION_ID.test(name)) continue;
    await locks.request(ownerLock(name), { ifAvailable: true }, async (lock) => {
      if (lock) await root.removeEntry(name, { recursive: true });
    });
  }
}

async function fitsBudget(root: FileSystemDirectoryHandle, bytes: number) {
  let remaining = MAX_STORED_BYTES - bytes;
  if (remaining < 0) return false;
  for await (const [name, handle] of root.entries()) {
    if (handle.kind !== 'directory' || !SESSION_ID.test(name)) continue;
    const session = await root.getDirectoryHandle(name);
    for await (const [key, tile] of session.entries()) {
      if (tile.kind !== 'file' || !TILE_NAME.test(key)) continue;
      const file = await (await session.getFileHandle(key)).getFile();
      remaining -= file.size;
      if (remaining < 0) return false;
    }
  }
  return true;
}

async function assertNewTile(session: FileSystemDirectoryHandle, key: string) {
  try {
    await session.getFileHandle(key);
  } catch (error) {
    if (error instanceof DOMException && error.name === 'NotFoundError') return;
    throw error;
  }
  throw new Error('tile_already_written');
}

export async function openTileStore(): Promise<TileStore> {
  const locks = navigator.locks;
  if (!locks || typeof navigator.storage?.getDirectory !== 'function') {
    throw new Error('tile_storage_unavailable');
  }
  const opfs = await navigator.storage.getDirectory();
  const id = crypto.randomUUID();
  const releaseOwner = await claimOwner(locks, id);
  let root: FileSystemDirectoryHandle;
  let session: FileSystemDirectoryHandle;
  try {
    [root, session] = await locks.request(STORAGE_LOCK, async () => {
      const directory = await opfs.getDirectoryHandle(ROOT_NAME, { create: true });
      await removeOrphans(directory, locks);
      const owned = await directory.getDirectoryHandle(id, { create: true });
      return [directory, owned];
    });
  } catch (error) {
    await releaseOwner();
    throw error;
  }

  let disposal: Promise<void> | undefined;
  const withOpenStore = async <T>(operation: () => Promise<T>): Promise<T> => {
    if (disposal) throw new Error('tile_store_closed');
    return locks.request(STORAGE_LOCK, operation);
  };
  return {
    write(index, blob) {
      return withOpenStore(async () => {
        if (!Number.isSafeInteger(index) || index < 0 || blob.size === 0) {
          throw new Error('invalid_tile');
        }
        const key = index + '.png';
        await assertNewTile(session, key);
        if (!(await fitsBudget(root, blob.size))) throw new Error('tile_storage_limit');
        const handle = await session.getFileHandle(key, { create: true });
        let stream: FileSystemWritableFileStream | undefined;
        try {
          stream = await handle.createWritable();
          await stream.write(blob);
          await stream.close();
          return key;
        } catch (error) {
          await stream?.abort().catch(() => {});
          await session.removeEntry(key).catch(() => {});
          throw error;
        }
      });
    },
    read(key) {
      return withOpenStore(async () => {
        if (!TILE_NAME.test(key)) throw new Error('invalid_tile_key');
        return (await session.getFileHandle(key)).getFile();
      });
    },
    dispose() {
      disposal ??= (async () => {
        try {
          await locks.request(STORAGE_LOCK, () => root.removeEntry(id, { recursive: true }));
        } finally {
          await releaseOwner();
        }
      })();
      return disposal;
    },
  };
}
