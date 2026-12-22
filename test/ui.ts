// The dashboard's pure helpers: invite links and how agents are named.
import { ok, section, summary } from '../scripts/lib.ts';
import { agentColor, agentLabel, setPeople } from '../web/src/lib/agents.ts';
import { inviteToken } from '../web/src/lib/invite.ts';

section('Invite links');
ok('token from the fragment', inviteToken('#invite=inv_a-B_9') === 'inv_a-B_9');
ok('other fragments are not invites', ['', '#', '#team', '#agents', '#invite=', '#x#invite=1'].every((h) => inviteToken(h) === null));

section('Agent names');
setPeople([{ id: 'owner', name: 'Ada' }, { id: 'sam', name: 'Sam Smith' }]);
ok('your own agent keeps its plain name', agentLabel('claude') === 'Claude' && agentLabel('my-bot') === 'My-bot');
ok('someone else’s carries theirs', agentLabel('sam/claude') === 'Sam Smith’s Claude' && agentLabel('owner/chatgpt') === 'Ada’s ChatGPT', agentLabel('sam/claude'));
ok('unknown person → handle', agentLabel('kim/n8n') === 'Kim’s n8n');
ok('same colour as the platform', agentColor('sam/claude') === agentColor('claude'));

process.exit(summary());
