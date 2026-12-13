export type SessionProvider = 'none' | 'codex' | 'agy' | 'hcom' | 'claude' | 'gemini';
const commonKeys = /^(PATH|PATHEXT|SYSTEMROOT|WINDIR|COMSPEC|TEMP|TMP|HOME|USERPROFILE|HOMEDRIVE|HOMEPATH|APPDATA|LOCALAPPDATA|PROGRAMDATA|PROGRAMFILES(?:\(X86\))?|PROGRAMW6432|NUMBER_OF_PROCESSORS|PROCESSOR_ARCHITECTURE|LANG|LC_[A-Z_]+|TZ|TERM|COLORTERM|NO_COLOR|FORCE_COLOR|CI|HTTPS?_PROXY|ALL_PROXY|NO_PROXY|SSL_CERT_FILE|SSL_CERT_DIR)$/i;
const providerKeys: Record<SessionProvider, RegExp> = {
  none: /$^/,
  codex: /^(OPENAI_API_KEY|OPENAI_BASE_URL|OPENAI_ORG_ID|OPENAI_PROJECT_ID|CODEX_HOME)$/i,
  agy: /^(GEMINI_API_KEY|GOOGLE_API_KEY|GOOGLE_APPLICATION_CREDENTIALS)$/i,
  hcom: /^CODEX_HOME$/i,
  claude: /^(ANTHROPIC_API_KEY|ANTHROPIC_BASE_URL|CLAUDE_CONFIG_DIR)$/i,
  gemini: /^(GEMINI_API_KEY|GOOGLE_API_KEY|GOOGLE_APPLICATION_CREDENTIALS)$/i,
};

export function sessionEnvironment(source: NodeJS.ProcessEnv, hcomDir?: string, provider: SessionProvider = 'none'): NodeJS.ProcessEnv {
  const env = Object.fromEntries(Object.entries(source).filter(([key]) => commonKeys.test(key) || providerKeys[provider].test(key)));
  if (hcomDir !== undefined) env.HCOM_DIR = hcomDir;
  return env;
}
