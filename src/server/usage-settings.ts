import { existsSync, readFileSync, writeFileSync, renameSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

export interface UsageAccess { claude: boolean; gemini: boolean }

export function createUsageSettings(dataDir: string): { get(): UsageAccess; set(value: UsageAccess): void } {
  const path = join(dataDir, 'usage-access.json');
  let current: UsageAccess = { claude: false, gemini: false };
  if (existsSync(path)) {
    try {
      const saved = JSON.parse(readFileSync(path, 'utf8'));
      current = { claude: saved.claude === true, gemini: saved.gemini === true };
    } catch { /* 읽기 실패 시 인증 파일 접근은 비활성화 상태로 유지한다. */ }
  }
  return {
    get: () => ({ ...current }),
    set(value) {
      mkdirSync(dataDir, { recursive: true });
      writeFileSync(path + '.tmp', JSON.stringify(value), { mode: 0o600 });
      renameSync(path + '.tmp', path);
      current = { ...value };
    },
  };
}
