/** Invite links are `<hub>/#invite=<token>`: the fragment never reaches a server. */
export const inviteToken = (hash: string): string | null => /^#invite=(.+)$/.exec(hash)?.[1] ?? null;
