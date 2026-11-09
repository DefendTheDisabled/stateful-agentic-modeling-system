import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
writeFileSync(join(process.argv[2]!, 'ran'), String(process.pid));
// No model, endpoint, or inherited job opener. A transferred handle is simply
// held until this fixture's bounded idle exit, like the production supervisor.
setTimeout(() => process.exit(0), 1_000);
