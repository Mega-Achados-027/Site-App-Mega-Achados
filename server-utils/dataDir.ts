import path from 'path';

const SAFE_ABSOLUTE_PATH_RE = /^\/[A-Za-z0-9/_.-]+$/;
const warnedEnvVars = new Set<string>();

function cleanPathEnv(raw: string | undefined): string {
  let v = String(raw || '').trim();
  while (
    v.length >= 2 &&
    ((v.startsWith('"') && v.endsWith('"')) ||
      (v.startsWith("'") && v.endsWith("'")) ||
      (v.startsWith('`') && v.endsWith('`')))
  ) {
    v = v.slice(1, -1).trim();
  }
  return v;
}

function isValidExternalMountPath(rawValue: string, defaultDataDir: string): boolean {
  if (!rawValue) return false;
  // Must be an explicit absolute path with only safe path characters (rejects passwords/autofill like "Ju140576@")
  if (!SAFE_ABSOLUTE_PATH_RE.test(rawValue)) return false;
  if (rawValue.includes('..')) return false;
  const resolved = path.resolve(rawValue);
  if (resolved === '/' || resolved === path.resolve(process.cwd())) return false;

  // Never allow creating arbitrary sibling folders inside the repository root —
  // anything inside the project root MUST live inside data/
  const projectRoot = path.resolve(process.cwd());
  const relToRoot = path.relative(projectRoot, resolved);
  const isInsideRepoRoot =
    relToRoot === '' || (!relToRoot.startsWith('..') && !path.isAbsolute(relToRoot));
  if (isInsideRepoRoot) {
    const relToData = path.relative(defaultDataDir, resolved);
    const isInsideDataDir =
      relToData === '' || (!relToData.startsWith('..') && !path.isAbsolute(relToData));
    return isInsideDataDir;
  }

  // Outside the repo root (e.g. Render Persistent Disk mounted at /var/data): allow only in production/Render
  return Boolean(process.env.RENDER) || process.env.NODE_ENV === 'production';
}

export function resolveSafeDataDir(baseDir = process.cwd()): string {
  const defaultDataDir = path.resolve(baseDir, 'data');
  const raw = cleanPathEnv(process.env.DATA_DIR);
  if (!raw) return defaultDataDir;

  if (isValidExternalMountPath(raw, defaultDataDir)) {
    return path.resolve(raw);
  }

  if (!warnedEnvVars.has('DATA_DIR')) {
    warnedEnvVars.add('DATA_DIR');
    console.warn(
      `[DataDir] Ignorando variável DATA_DIR inválida ou fora de data/ — usando diretório seguro padrão "${defaultDataDir}".`,
    );
  }
  return defaultDataDir;
}

export function resolveSafeWhatsappAuthDir(baseDir = process.cwd()): string {
  const safeDataDir = resolveSafeDataDir(baseDir);
  const defaultAuthDir = path.join(safeDataDir, 'whatsapp-auth');
  const raw = cleanPathEnv(process.env.WHATSAPP_AUTH_DIR);
  if (!raw) return defaultAuthDir;

  if (isValidExternalMountPath(raw, path.resolve(baseDir, 'data'))) {
    return path.resolve(raw);
  }

  if (!warnedEnvVars.has('WHATSAPP_AUTH_DIR')) {
    warnedEnvVars.add('WHATSAPP_AUTH_DIR');
    console.warn(
      `[DataDir] Ignorando variável WHATSAPP_AUTH_DIR inválida ou fora de data/ — usando diretório seguro padrão "${defaultAuthDir}".`,
    );
  }
  return defaultAuthDir;
}
