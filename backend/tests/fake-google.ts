/**
 * A stand-in for Google's OAuth and Drive APIs, recording calls. Shapes follow Google's docs; the
 * real APIs will still be tried against a real account before this is called done.
 */

export interface FakeFile {
  id: string;
  name: string;
  mimeType: string;
  content: string;
  version: number;
  modifiedTime?: string;
  shareWith?: string[];
  owner?: { displayName: string; emailAddress: string };
}

export function fakeGoogle() {
  const state = {
    files: new Map<string, FakeFile>(),
    changes: [] as { fileId: string; removed?: boolean }[],
    accessToken: 'access-1',
    tokenExpired: false,
    revoked: false,
    refreshes: 0,
    calls: [] as string[],
    downloads: 0,
  };

  const asDrive = (f: FakeFile) => ({
    id: f.id,
    name: f.name,
    mimeType: f.mimeType,
    createdTime: '2026-10-01T10:00:00Z',
    modifiedTime: f.modifiedTime ?? '2026-11-20T10:00:00Z',
    webViewLink: `https://docs.google.com/d/${f.id}`,
    size: String(f.content.length),
    version: String(f.version),
    owners: [f.owner ?? { displayName: 'Ama Mensah', emailAddress: 'ama@example.com' }],
    permissions: [
      {
        type: 'user',
        role: 'owner',
        emailAddress: (f.owner ?? { emailAddress: 'ama@example.com' }).emailAddress,
      },
      ...(f.shareWith ?? []).map((e) => ({ type: 'user', role: 'reader', emailAddress: e })),
      { type: 'anyone', role: 'reader' },
    ],
  });

  const fetchImpl = (async (input: string, init: RequestInit = {}) => {
    const url = new URL(input);
    state.calls.push(`${init.method ?? 'GET'} ${url.host}${url.pathname}`);
    const auth = new Headers(init.headers).get('authorization');

    if (url.href === 'https://oauth2.googleapis.com/token') {
      const body = new URLSearchParams(String(init.body));
      if (body.get('grant_type') === 'refresh_token') {
        if (state.revoked) return Response.json({ error: 'invalid_grant' }, { status: 400 });
        state.refreshes++;
        state.accessToken = `access-${state.refreshes + 1}`;
        state.tokenExpired = false;
        return Response.json({ access_token: state.accessToken, expires_in: 3600 });
      }
      return Response.json({
        access_token: state.accessToken,
        refresh_token: 'refresh-1',
        expires_in: 3600,
        scope:
          'openid https://www.googleapis.com/auth/userinfo.email https://www.googleapis.com/auth/drive.readonly',
      });
    }
    if (url.href === 'https://openidconnect.googleapis.com/v1/userinfo') {
      return Response.json({ sub: 'google-sub-1', email: 'Ama@Example.com', name: 'Ama Mensah' });
    }

    if (url.host !== 'www.googleapis.com') return new Response('unexpected host', { status: 500 });
    if (auth !== `Bearer ${state.accessToken}` || state.tokenExpired) {
      return new Response('{"error":"unauthorized"}', { status: 401 });
    }
    const path = url.pathname.replace('/drive/v3', '');
    if (path === '/changes/startPageToken')
      return Response.json({ startPageToken: String(state.changes.length) });
    if (path === '/files') {
      const all = [...state.files.values()];
      const start = Number(url.searchParams.get('pageToken') ?? 0);
      const page = all.slice(start, start + 2);
      return Response.json({
        files: page.map(asDrive),
        ...(start + 2 < all.length && { nextPageToken: String(start + 2) }),
      });
    }
    if (path === '/changes') {
      const from = Number(url.searchParams.get('pageToken'));
      const changes = state.changes.slice(from).map((c) => {
        const f = state.files.get(c.fileId);
        return c.removed || !f
          ? { fileId: c.fileId, removed: true }
          : { fileId: c.fileId, file: asDrive(f) };
      });
      return Response.json({ changes, newStartPageToken: String(state.changes.length) });
    }
    const m = /^\/files\/([^/]+)(\/export)?$/.exec(path);
    if (m) {
      const f = state.files.get(m[1]!);
      if (!f) return new Response('not found', { status: 404 });
      state.downloads++;
      return new Response(f.content);
    }
    return new Response('not found', { status: 404 });
  }) as unknown as typeof fetch;

  return { state, fetchImpl };
}
