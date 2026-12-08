const { app, BrowserWindow, dialog, ipcMain, shell } = require('electron');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');

let mainWindow;
let selectedRoots = [];
const IGNORED_DIRECTORIES = new Set([
  '.finn', '.finn-app', '.finns-finds',
  'Duplicates - Review', 'Groups', 'node_modules', '.git'
]);

function rootsFile() {
  return path.join(app.getPath('userData'), 'connected-folders.json');
}

async function loadRoots() {
  try {
    const saved = JSON.parse(await fsp.readFile(rootsFile(), 'utf8'));
    selectedRoots = Array.isArray(saved)
      ? saved.filter((item) => item && typeof item.path === 'string')
      : [];
  } catch {
    selectedRoots = [];
  }
}

async function saveRoots() {
  await fsp.mkdir(app.getPath('userData'), { recursive: true });
  const temp = `${rootsFile()}.tmp`;
  await fsp.writeFile(temp, JSON.stringify(selectedRoots, null, 2), 'utf8');
  await fsp.rename(temp, rootsFile());
}

function isInside(parent, candidate) {
  const relative = path.relative(parent, candidate);
  return relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative));
}

function findRootFor(filePath) {
  const resolved = path.resolve(filePath);
  return selectedRoots.find((root) => isInside(root.path, resolved));
}

function safeFolderParts(folderName) {
  if (typeof folderName !== 'string' || !folderName.trim()) {
    throw new Error('A destination folder name is required.');
  }
  const parts = folderName.split(/[\\/]+/).filter(Boolean);
  if (!parts.length || parts.some((part) => part === '.' || part === '..' || part.includes('\0'))) {
    throw new Error('That destination folder name is not valid.');
  }
  return parts;
}

async function scanOneRoot(root) {
  const files = [];
  async function walk(directory, relative = '') {
    let entries;
    try {
      entries = await fsp.readdir(directory, { withFileTypes: true });
    } catch (error) {
      // Finder packages, protected folders and temporarily unavailable locations
      // should not prevent the rest of the selected folders from scanning.
      if (error.code === 'EACCES' || error.code === 'EPERM' || error.code === 'ENOENT') return;
      throw error;
    }

    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue;
      const absolute = path.join(directory, entry.name);
      const childRelative = relative ? path.join(relative, entry.name) : entry.name;

      if (entry.isDirectory()) {
        if (IGNORED_DIRECTORIES.has(entry.name)) continue;
        await walk(absolute, childRelative);
        continue;
      }
      if (!entry.isFile()) continue;

      try {
        const stat = await fsp.stat(absolute);
        files.push({
          name: entry.name,
          relative: childRelative.split(path.sep).join('/'),
          size: stat.size,
          lastModified: stat.mtimeMs,
          type: '',
          path: absolute,
          rootPath: root.path
        });
      } catch (error) {
        if (error.code !== 'EACCES' && error.code !== 'EPERM' && error.code !== 'ENOENT') throw error;
      }
    }
  }
  await walk(root.path);
  return files;
}

async function scanAllRoots() {
  const existing = [];
  const files = [];
  for (const root of selectedRoots) {
    try {
      const stat = await fsp.stat(root.path);
      if (!stat.isDirectory()) continue;
      existing.push({ name: path.basename(root.path), path: root.path });
      files.push(...await scanOneRoot(root));
    } catch (error) {
      if (error.code !== 'ENOENT' && error.code !== 'EACCES' && error.code !== 'EPERM') throw error;
    }
  }
  selectedRoots = existing;
  await saveRoots();
  return { roots: selectedRoots, files };
}

function uniqueDestinationName(destinationDirectory, fileName) {
  const extension = path.extname(fileName);
  const base = path.basename(fileName, extension);
  let candidate = fileName;
  let index = 1;
  while (fs.existsSync(path.join(destinationDirectory, candidate))) {
    candidate = `${base} (${index++})${extension}`;
  }
  return candidate;
}

async function moveFile({ sourcePath, rootPath, folderName }) {
  if (typeof sourcePath !== 'string' || typeof rootPath !== 'string') {
    throw new Error('The selected file path is missing.');
  }
  const root = selectedRoots.find((item) => path.resolve(item.path) === path.resolve(rootPath));
  const source = path.resolve(sourcePath);
  if (!root || !isInside(root.path, source) || source === path.resolve(root.path)) {
    throw new Error('Finn can only move files inside a folder you selected.');
  }
  const sourceStat = await fsp.stat(source);
  if (!sourceStat.isFile()) throw new Error('The selected item is not a file.');

  const parts = safeFolderParts(folderName);
  let destinationDirectory = root.path;
  for (const part of parts) {
    destinationDirectory = path.join(destinationDirectory, part);
    if (!isInside(root.path, destinationDirectory)) throw new Error('That destination is outside the selected folder.');
    await fsp.mkdir(destinationDirectory, { recursive: true });
  }

  const destinationName = uniqueDestinationName(destinationDirectory, path.basename(source));
  const destination = path.join(destinationDirectory, destinationName);
  if (!isInside(root.path, destination)) throw new Error('That destination is outside the selected folder.');

  try {
    await fsp.rename(source, destination);
  } catch (error) {
    if (error.code !== 'EXDEV') throw error;
    await fsp.copyFile(source, destination, fs.constants.COPYFILE_EXCL);
    await fsp.unlink(source);
  }
  return { moved: true, destinationPath: destination };
}

function hashFile(filePath) {
  if (typeof filePath !== 'string') throw new Error('A file path is required.');
  const root = findRootFor(filePath);
  if (!root) throw new Error('Finn can only compare files inside a folder you selected.');
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(filePath);
    stream.on('error', reject);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1440,
    height: 920,
    minWidth: 900,
    minHeight: 620,
    title: 'Finn',
    backgroundColor: '#FCEE9E',
    show: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true
    }
  });

  mainWindow.once('ready-to-show', () => mainWindow.show());
  mainWindow.loadFile(path.join(__dirname, 'index.html'));
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith('https://')) shell.openExternal(url);
    return { action: 'deny' };
  });
}

app.whenReady().then(async () => {
  await loadRoots();
  createWindow();
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});

ipcMain.handle('finn:choose-folders', async () => {
  const result = await dialog.showOpenDialog(mainWindow, {
    title: 'Choose folders for Finn',
    buttonLabel: 'Connect folders',
    properties: ['openDirectory', 'multiSelections', 'createDirectory']
  });
  if (!result.canceled && result.filePaths.length) {
    const additions = result.filePaths.map((folderPath) => ({
      name: path.basename(folderPath),
      path: path.resolve(folderPath)
    }));
    const byPath = new Map(selectedRoots.map((root) => [path.resolve(root.path), root]));
    for (const root of additions) byPath.set(root.path, root);
    selectedRoots = [...byPath.values()];
    await saveRoots();
  }
  return { canceled: result.canceled, roots: selectedRoots };
});

ipcMain.handle('finn:get-roots', async () => selectedRoots);
ipcMain.handle('finn:remove-root', async (_event, rootPath) => {
  if (typeof rootPath !== 'string') throw new Error('The folder path is missing.');
  const target = path.resolve(rootPath);
  const before = selectedRoots.length;
  selectedRoots = selectedRoots.filter((root) => path.resolve(root.path) !== target);
  if (selectedRoots.length !== before) await saveRoots();
  return selectedRoots;
});
ipcMain.handle('finn:scan', async () => scanAllRoots());
ipcMain.handle('finn:get-storage-space', async () => {
  const stats = await fsp.statfs(app.getPath('userData'));
  return {
    freeBytes: Number(stats.bavail) * Number(stats.bsize),
    totalBytes: Number(stats.blocks) * Number(stats.bsize)
  };
});
ipcMain.handle('finn:move-file', async (_event, details) => moveFile(details));
ipcMain.handle('finn:hash-file', async (_event, filePath) => hashFile(filePath));
ipcMain.handle('finn:reveal', async (_event, filePath) => {
  const root = findRootFor(filePath);
  if (!root) throw new Error('Finn can only reveal files inside a folder you selected.');
  shell.showItemInFolder(filePath);
  return true;
});
