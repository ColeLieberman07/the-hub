// There is one copy of the privacy rules. Sharing is what they turn on, so no other
// source file may look at it (the Team page writes and lists a person's own shares).
import { readdirSync, readFileSync } from 'node:fs';
import { ok, ROOT, section, summary } from '../scripts/lib.ts';

const files = (readdirSync(`${ROOT}src`, { recursive: true }) as string[]).map((f) => f.replaceAll('\\', '/')).filter((f) => f.endsWith('.ts'));
const using = (pattern: RegExp) => files.filter((f) => pattern.test(readFileSync(`${ROOT}src/${f}`, 'utf8'))).sort().join();

section('One copy of the privacy rules');
ok('only visibility.ts decides from shares (admin/team.ts manages them)', using(/topic_shares/) === 'admin/team.ts,core/visibility.ts', using(/topic_shares/));
ok('only visibility.ts turns an item or event into its private form', using(/private: true,|kind: 'private'/) === 'core/visibility.ts', using(/private: true,|kind: 'private'/));

process.exit(summary());
