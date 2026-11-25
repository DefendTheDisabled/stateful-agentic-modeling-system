/** ACF per-user layout, as the tests' own literal oracle, independent of src's formula: SAMS's default
 * embedding folders are `<base>/ACF/sams/{models,broker}` on Windows and `<base>/acf/sams/{models,broker}`
 * elsewhere. Explicit SAMS_MODELS_ROOT / SAMS_BROKER_RUNTIME_DIR values never receive these segments. */
import { join } from 'node:path';

export const acfFolderFor = (platform: string): 'ACF' | 'acf' => (platform === 'win32' ? 'ACF' : 'acf');
/** The default model root M beneath an XDG_CACHE_HOME or platform cache base, for this host. */
export const defaultModelsUnder = (cacheBase: string, platform: string = process.platform): string =>
  join(cacheBase, acfFolderFor(platform), 'sams', 'models');
/** The default broker runtime root R beneath an XDG_STATE_HOME or platform state base, for this host. */
export const defaultBrokerUnder = (stateBase: string, platform: string = process.platform): string =>
  join(stateBase, acfFolderFor(platform), 'sams', 'broker');
