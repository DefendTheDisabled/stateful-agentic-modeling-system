import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const owner = JSON.parse(readFileSync(fileURLToPath(new URL('../../../scripts/v2/h4/sams-owner-manifest.json', import.meta.url)), 'utf8'));
test('S04d static declarations contain exactly the 13 S4 shapes and paired v1 variants', () => {
  expect(owner.sanctionedDaemons).toHaveLength(13);
  const shapes:Record<string,number>={'sams-broker-supervisor-nomic':16,'sams-broker-worker-nomic':6,'sams-broker-supervisor-8b':26,
    'sams-broker-worker-8b':16,'sams-broker-supervisor-8b-short':18,'sams-broker-worker-8b-short':8,'sams-llama-server-8b':37};
  expect(new Set(owner.sanctionedDaemons.map((row:any)=>row.name)).size).toBe(13);
  for(const row of owner.sanctionedDaemons){
    const name=row.name.replace(/-v1$/,'');expect(row.argv).toHaveLength(shapes[name]);
    expect(row.maxIdleMs).toBe(name.includes('nomic')?405000:2055000);
    if(row.name.endsWith('-v1')){
      const v2=owner.sanctionedDaemons.find((entry:any)=>entry.name===name);
      expect(row.image).toBe(v2.image.replace('1.4.2','1.3.14'));
      expect(row.argv).toEqual(v2.argv.map((arg:string)=>arg.replace('oc-home\\\\plugins\\\\sams\\\\[0-9a-f]{8}',
        '_agent-worktrees\\\\state-model\\\\state-model\\\\bn[0-9a-z]+\\\\worktree\\\\sams')));
    }
  }
});
test('S04d declarations discriminate script suffixes, wrong image and extra argv', () => {
  for (const row of owner.sanctionedDaemons) {
    const args = row.argv.map((arg: string) => arg.startsWith('/') ? arg.includes('pipe') ? '\\\\.\\pipe\\sams-broker-' + 'a'.repeat(32) + '-' + 'b'.repeat(32)
      : arg.includes('--port') ? '1234' : arg.includes('sams-[') ? 'sams-' + 'a'.repeat(32) : arg.includes('[1-9]') ? '1234'
      : arg.slice(2,-2).replaceAll('\\\\', '\\').replaceAll('\\.', '.').replace('[0-9a-f]{8}', '1234abcd').replace('bn[0-9a-z]+', 'bn2') : arg);
    const matches = (image: string, argv: string[]) => image.toLowerCase() === row.image.toLowerCase() && argv.length === row.argv.length && argv.every((arg, index) => {
      const expected = row.argv[index]; return expected.startsWith('/') ? new RegExp(expected.slice(1,-1)).test(arg) : expected === arg;
    });
    expect(matches(row.image, args), row.name).toBe(true);
    expect(matches(row.image + '.wrong', args), row.name).toBe(false);
    expect(matches(row.image, [...args, 'confusable']), row.name).toBe(false);
    for (let i=0;i<args.length;i++) if (row.argv[i].includes('supervisor-main') || row.argv[i].includes('worker')) {
      const wrong=[...args]; wrong[i] += '.extra'; expect(matches(row.image,wrong), row.name).toBe(false);
    }
  }
});
