/** CP-stm-108 Windows config shielding, shared with the model-free CUDA listing. No new inherited keys. */
export function llamaEnvironment(configRoot: string, key: string, source: NodeJS.ProcessEnv = process.env,
  platform: string = process.platform): Record<string, string> {
  if (platform === 'linux') return { HOME: configRoot, XDG_CONFIG_HOME: configRoot, LLAMA_API_KEY: key };
  const env: Record<string, string> = {};
  for (const name of ['SystemRoot', 'WINDIR', 'TEMP', 'TMP', 'NUMBER_OF_PROCESSORS']) {
    if (source[name] !== undefined) env[name] = source[name]!;
  }
  return { ...env, PROGRAMDATA: configRoot, APPDATA: configRoot, LLAMA_API_KEY: key };
}
