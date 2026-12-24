jest.mock('@kubernetes/client-node', () => ({}));
import axios from 'axios';
import { DomainRoutes, renderDomainPair, serializeDomainRoutes } from './domain-routes';
import { CustomDomainRow, CustomDomainsRepository } from './domain.repository';
import { DomainService } from './domain.service';
import { renderDeployRepoFiles } from '../deploy/templates';

const domain = 'garden-team.co.kr';
const alias = 'www.' + domain;
const app = { login: 'gardener', appName: 'garden', fullName: 'gardener/garden' };
const address = '192.0.2.1';
const tracked = 'argocd.argoproj.io/tracking-id';

function setup() {
  const repo = new CustomDomainsRepository({ dbPath: ':memory:' } as never);
  repo.onModuleInit();
  const dns = { resolveTxt: jest.fn(), resolveA: jest.fn().mockResolvedValue([address]),
    resolveCname: jest.fn().mockResolvedValue([domain + '.']), resolveAAAA: jest.fn().mockResolvedValue([]) };
  const github = { getInstallationTokenForRepo: jest.fn().mockResolvedValue('token'), commitFilesAtomic: jest.fn().mockResolvedValue('new') };
  const routeService = { prepare: jest.fn(async (row: CustomDomainRow) => renderDomainPair(row)),
    current: jest.fn().mockResolvedValue(false), removed: jest.fn().mockResolvedValue(false) };
  const cert = { get: jest.fn().mockResolvedValue({ ready: true, dnsNames: [domain, alias] }), invalidate: jest.fn() };
  const config = { customDomainIpv4: address, deployOwner: 'platform-deploy', domainsBase: 'domains.swkoo.kr' };
  const service = new DomainService(repo, dns as never, github as never, cert as never, { audit: jest.fn() } as never,
    config as never, routeService as never);
  jest.spyOn(axios, 'get').mockImplementation(async url => url.endsWith('heads/main') ? { data: { object: { sha: 'old' } } }
    : { data: { content: Buffer.from('resources:\n  - namespace.yaml\n').toString('base64') } });
  return { repo, dns, github, routeService, service };
}

afterEach(() => jest.restoreAllMocks());

it('claims both hosts, verifies independent TXT records and waits for live routing', async () => {
  const s = setup();
  try {
    const info = await s.service.register({ userId: 1, current: app as never, domain, primary: 'www' });
    expect(info.pair?.primary).toBe(alias);
    const proof = info.pair!.records.filter(record => record.type === 'TXT');
    expect(proof[0].value).not.toBe(proof[1].value);
    await expect(s.service.register({ userId: 2, current: { ...app, login: 'another' } as never, domain: alias })).rejects.toThrow();
    s.dns.resolveTxt.mockImplementation(async host => [proof.find(record => record.host === host)!.value]);
    expect((await s.service.verify(app as never)).status).toBe('applying');
    expect(s.github.commitFilesAtomic).toHaveBeenCalledWith(expect.objectContaining({
      owner: 'platform-deploy', repo: 'gardener', expectedHeadSha: 'old',
    }));
    const persisted = s.repo.findForRender('gardener', 'garden')!;
    const files = renderDeployRepoFiles({ login: app.login, appName: app.appName, appsDomain: 'apps.swkoo.kr',
      customDomain: { domain, routeManifest: persisted.routeManifest },
    } as never);
    expect(files['garden/custom-domain-ingress.yaml']).toBe(persisted.routeManifest);
    expect(persisted.routeManifest).toContain('https://www.garden-team.co.kr/${1}');
    s.routeService.current.mockResolvedValueOnce(true);
    expect((await s.service.get(app.login, app as never)).url).toBe('https://' + alias);
  } finally { s.repo.onModuleDestroy(); }
});

it('rejects a single proof and retains the reservation through asynchronous route deletion', async () => {
  const s = setup();
  try {
    const info = await s.service.register({ userId: 1, current: app as never, domain });
    s.dns.resolveTxt.mockResolvedValue([info.pair!.records.find(record => record.type === 'TXT')!.value]);
    expect((await s.service.verify(app as never)).lastErrorReason).toBe('DNS_TXT_MISMATCH');
    expect(s.github.commitFilesAtomic).not.toHaveBeenCalled();
    const row = s.repo.findByDomain(domain)!;
    s.repo.saveRouteManifest(row.id, 'saved-manifest', 'garden-custom-domain-tls');
    await s.service.delete(app as never);
    expect(s.repo.findByDomain(alias)?.status).toBe('removing');
    s.routeService.removed.mockResolvedValueOnce(true);
    expect((await s.service.get(app.login, app as never)).status).toBeNull();
    expect(s.repo.findByDomain(alias)).toBeUndefined();
  } finally { s.repo.onModuleDestroy(); }
});

it('imports the same objects and rejects a shared route or a mismatched certificate owner', async () => {
  const row = { login: app.login, appName: app.appName, domain, aliasDomain: alias, primaryHost: domain, importExisting: 1 } as CustomDomainRow;
  const fixture = renderDomainPair(row);
  const [middleware, http, https] = fixture.resources;
  https.metadata!.uid = 'original-ingress-uid';
  const handlers = {
    ingress: jest.fn().mockResolvedValue({ items: [http, https] }),
    cert: jest.fn().mockResolvedValue({
      metadata: { ownerReferences: [{ kind: 'Ingress', uid: 'original-ingress-uid' }] },
      spec: { dnsNames: [alias, domain], issuerRef: { name: 'letsencrypt-custom-domains', kind: 'ClusterIssuer' }, secretName: fixture.certificateName },
      status: { conditions: [{ type: 'Ready', status: 'True' }] },
    }),
  };
  const routes = new DomainRoutes({ networking: { listIngressForAllNamespaces: handlers.ingress },
    custom: { listClusterCustomObject: async () => ({ items: [] }), listNamespacedCustomObject: async () => ({ items: [middleware] }) },
    getCertificate: handlers.cert } as never);
  const adopted = await routes.prepare(row);
  expect(adopted.resources.map(resource => resource.metadata!.name)).toEqual(fixture.resources.map(resource => resource.metadata!.name));
  const manifest = serializeDomainRoutes(adopted.resources);
  expect(manifest).toContain('Prune=false,Delete=false');
  expect(manifest).not.toContain('original-ingress-uid');
  expect(adopted.certificateName).toBe(fixture.certificateName);
  https.metadata!.annotations![tracked] = 'another-app:networking.k8s.io/Ingress:namespace/https';
  await expect(routes.prepare(row)).rejects.toThrow();
  delete https.metadata!.annotations![tracked];
  https.metadata!.uid = 'replaced-ingress';
  await expect(routes.prepare(row)).rejects.toThrow();
});
