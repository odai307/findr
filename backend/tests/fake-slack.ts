/** A stand-in for Slack's Web API (shapes from Slack's docs), recording calls. */

export interface FakeMessage {
  ts: string;
  user: string;
  text: string;
  thread_ts?: string;
  edited?: { ts: string };
}

export function fakeSlack() {
  const state = {
    channels: [
      { id: 'C1', name: 'general', is_private: false, is_member: true },
      { id: 'C2', name: 'leadership', is_private: true, is_member: true },
      { id: 'C3', name: 'random', is_private: false, is_member: false },
    ],
    members: { C2: ['U1'] } as Record<string, string[]>,
    users: [
      { id: 'U1', name: 'ama', profile: { real_name: 'Ama Mensah', email: 'ama@example.com' } },
      { id: 'U2', name: 'kofi', profile: { real_name: 'Kofi Boateng', email: 'kofi@example.com' } },
    ],
    messages: {
      C1: [] as FakeMessage[],
      C2: [] as FakeMessage[],
      C3: [] as FakeMessage[],
    } as Record<string, FakeMessage[]>,
    revoked: false,
    calls: [] as string[],
  };

  const ok = (body: object) => Response.json({ ok: true, ...body });

  const fetchImpl = (async (input: string) => {
    const url = new URL(input);
    const method = url.pathname.replace('/api/', '');
    state.calls.push(method);
    if (state.revoked) return Response.json({ ok: false, error: 'token_revoked' });
    const p = url.searchParams;
    switch (method) {
      case 'auth.test':
        return ok({
          team_id: 'T1',
          team: 'Tamarind',
          url: 'https://tamarind.slack.com/',
          user_id: 'UBOT',
        });
      case 'conversations.list':
        return ok({ channels: state.channels });
      case 'users.list':
        return ok({ members: state.users });
      case 'conversations.members':
        return ok({ members: state.members[p.get('channel')!] ?? [] });
      case 'conversations.history': {
        const oldest = Number(p.get('oldest') ?? 0);
        const latest = Number(p.get('latest') ?? Infinity);
        const all = state.messages[p.get('channel')!] ?? [];
        const parents = all
          .filter((m) => !m.thread_ts || m.thread_ts === m.ts)
          .filter((m) => Number(m.ts) >= oldest && Number(m.ts) <= latest)
          .map((m) => {
            const replies = all.filter((r) => r.thread_ts === m.ts && r.ts !== m.ts);
            return replies.length ? { ...m, thread_ts: m.ts, reply_count: replies.length } : m;
          });
        return ok({ messages: parents.reverse() });
      }
      case 'conversations.replies': {
        const all = state.messages[p.get('channel')!] ?? [];
        const ts = p.get('ts')!;
        const thread = all.filter((m) => m.ts === ts || m.thread_ts === ts);
        if (!thread.length) return Response.json({ ok: false, error: 'thread_not_found' });
        return ok({
          messages: thread.map((m) =>
            m.ts === ts ? { ...m, thread_ts: ts, reply_count: thread.length - 1 } : m,
          ),
        });
      }
      default:
        return Response.json({ ok: false, error: 'unknown_method' });
    }
  }) as unknown as typeof fetch;

  /** A Slack timestamp for "n days ago at hh:mm UTC". */
  const ts = (daysAgo: number, hour = 10, minute = 0) => {
    const d = new Date();
    d.setUTCHours(hour, minute, 0, 0);
    return (Math.floor(d.getTime() / 1000) - daysAgo * 86_400).toFixed(6);
  };

  return { state, fetchImpl, ts };
}
