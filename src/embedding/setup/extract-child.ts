/** CP-stm-097 B: extracts the pinned members of one Linux tarball, in a child process of its own. Bun 1.4.2's
 * Bun.Archive takes the archive's bytes (up to 440 MB) and blocked the caller's event loop for 359–392 ms when it ran
 * in the service (measured 2026-11-20 on WSL2, against a bar of about 100 ms), so setup runs it here.
 *   bun --no-env-file --no-install extract-child.ts <archive> <output folder> <base64url JSON array of member names>
 * Exit 0 when the extraction finished; setup then checks every member itself. Prints nothing. */
const [archive, out, encoded] = process.argv.slice(2);
if (!archive || !out || !encoded) process.exit(2);
const members = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8')) as string[];
await new Bun.Archive(await Bun.file(archive).bytes()).extract(out, { glob: members });
process.exit(0);
export {};
