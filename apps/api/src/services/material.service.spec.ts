import MaterialService from './material.service';

const mockMail = jest.fn();
const mockGetDirectoryContents = jest.fn();
const mockLoggerError = jest.fn();

const owncloudHost = 'https://sync.example.de/remote.php/nonshib-webdav';
const nextcloudHost = 'https://sync.example.de/remote.php/dav/files/user';
let mockAccHost = owncloudHost;

jest.mock('config', () => ({
  get: (key: string) => ({
    accHost: mockAccHost,
    accUsername: 'user',
    accPassword: 'pass',
  })[key],
}));
jest.mock('webdav', () => ({
  createClient: jest.fn(() => ({ getDirectoryContents: mockGetDirectoryContents })),
}));
jest.mock('./mail.service', () => ({
  __esModule: true,
  default: jest.fn(() => ({ mail: mockMail })),
}));
jest.mock('@utils/logger', () => ({ logger: { error: (message: string) => mockLoggerError(message) } }));

const directory = [
  { filename: '/altklausuren', basename: 'altklausuren', type: 'directory', etag: '&quot;root&quot;' },
  { filename: '/altklausuren/Datenbanken', basename: 'Datenbanken', type: 'directory', etag: '&quot;db1&quot;', lastmod: 'Tue, 03 Mar 2026 10:00:00 GMT' },
  { filename: '/altklausuren/Mathematik I', basename: 'Mathematik I', type: 'directory', etag: '&quot;ma1&quot;', lastmod: 'invalid' },
  { filename: '/altklausuren/readme.txt', basename: 'readme.txt', type: 'file', etag: '&quot;txt&quot;' },
];

const ocsOk = (name: string) => ({
  ok: true,
  json: async () => ({ ocs: { meta: { status: 'ok' }, data: { url: 'https://sync.example.de/s/' + name } } }),
});

describe('MaterialService', () => {
  const service = new MaterialService();
  const fetchMock = jest.fn();

  beforeEach(() => {
    mockMail.mockReset().mockResolvedValue(undefined);
    mockGetDirectoryContents.mockReset().mockResolvedValue(directory);
    mockLoggerError.mockReset();
    mockAccHost = owncloudHost;
    fetchMock.mockReset();
    global.fetch = fetchMock as unknown as typeof fetch;
  });

  it('lists only directories, with plain etags and their modification date', async () => {
    const materials = await service.getMaterials();

    expect(materials).toEqual([
      { name: 'altklausuren', etag: 'root', updated: undefined },
      { name: 'Datenbanken', etag: 'db1', updated: '2026-03-03T10:00:00.000Z' },
      { name: 'Mathematik I', etag: 'ma1', updated: undefined },
    ]);
  });

  it.each([
    ['ownCloud', owncloudHost],
    ['Nextcloud', nextcloudHost],
  ])('shares only the selected modules and mails the links on %s', async (_, accHost) => {
    mockAccHost = accHost;
    fetchMock.mockResolvedValueOnce(ocsOk('Mathematik I'));

    await service.createShares([{ name: 'Mathematik I', etag: 'ma1' }], 'max@uni-hildesheim.de');

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url.origin + url.pathname).toBe('https://sync.example.de/ocs/v2.php/apps/files_sharing/api/v1/shares');
    expect(url.searchParams.get('path')).toBe('/altklausuren/Mathematik I');
    expect(url.searchParams.get('name')).toBe('Mathematik I');
    expect(url.searchParams.get('label')).toBe('Mathematik I');
    expect(url.searchParams.get('shareType')).toBe('3');
    expect(url.searchParams.get('permissions')).toBe('1');
    expect(init.headers.Authorization).toBe('Basic ' + Buffer.from('user:pass').toString('base64'));

    const [to, , text] = mockMail.mock.calls[0];
    expect(to).toBe('max@uni-hildesheim.de');
    expect(text).toContain('Mathematik I ~> https://sync.example.de/s/Mathematik I');
  });

  it('sets the share to expire in 7 days', async () => {
    fetchMock.mockResolvedValueOnce(ocsOk('Datenbanken'));
    const expected = new Date();
    expected.setDate(expected.getDate() + 7);

    await service.createShares([{ name: 'Datenbanken', etag: 'db1' }], 'max@uni-hildesheim.de');

    expect(fetchMock.mock.calls[0][0].searchParams.get('expireDate')).toBe(expected.toISOString().slice(0, 10));
  });

  it('finds modules by name even if the etag is unquoted or has changed', async () => {
    mockGetDirectoryContents.mockResolvedValue(directory.map(f => ({ ...f, etag: f.etag.replace(/&quot;/g, '') + '-new' })));
    fetchMock.mockResolvedValueOnce(ocsOk('Datenbanken'));

    await service.createShares([{ name: 'Datenbanken', etag: 'db1' }], 'max@uni-hildesheim.de');

    expect(mockMail.mock.calls[0][2]).toContain('Datenbanken ~> https://sync.example.de/s/Datenbanken');
  });

  it('fails with 404 and sends no mail if no selected module exists', async () => {
    await expect(service.createShares([{ name: 'Gibt es nicht', etag: 'xyz' }], 'max@uni-hildesheim.de'))
      .rejects.toMatchObject({ status: 404 });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(mockMail).not.toHaveBeenCalled();
  });

  it('fails with 502 and sends no mail if the share cannot be created', async () => {
    fetchMock.mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ ocs: { meta: { status: 'failure' } } }) });

    await expect(service.createShares([{ name: 'Datenbanken', etag: 'db1' }], 'max@uni-hildesheim.de'))
      .rejects.toMatchObject({ status: 502 });
    expect(mockMail).not.toHaveBeenCalled();
  });

  it('fails with 502 on an HTTP error', async () => {
    fetchMock.mockResolvedValueOnce({ ok: false, status: 403, json: async () => ({ ocs: { meta: { status: 'failure', message: 'Password required' } } }) });

    await expect(service.createShares([{ name: 'Datenbanken', etag: 'db1' }], 'max@uni-hildesheim.de'))
      .rejects.toMatchObject({ status: 502 });
    expect(mockLoggerError).toHaveBeenCalledWith(expect.stringContaining('Password required'));
  });
});
