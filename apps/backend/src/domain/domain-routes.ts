import { ConflictException, Injectable, ServiceUnavailableException } from '@nestjs/common';
import type { V1Ingress, V1ObjectMeta } from '@kubernetes/client-node';
import { KubeClient } from '../kube/kube.client';
import { CustomDomainRow } from './domain.repository';

const issuer = 'letsencrypt-custom-domains';
const entrypoints = 'traefik.ingress.kubernetes.io/router.entrypoints';
const middlewares = 'traefik.ingress.kubernetes.io/router.middlewares';
const routerTls = 'traefik.ingress.kubernetes.io/router.tls';
const clusterIssuer = 'cert-manager.io/cluster-issuer';
const tracking = 'argocd.argoproj.io/tracking-id';
const adoptionAnnotations = {
  'argocd.argoproj.io/sync-options': 'Prune=false,Delete=false',
  'argocd.argoproj.io/compare-options': 'IgnoreExtraneous',
};

interface Middleware {
  apiVersion: string;
  kind: string;
  metadata: V1ObjectMeta;
  spec: { redirectRegex?: { regex: string; replacement: string; permanent: boolean } };
}

type RouteObject = V1Ingress | Middleware;

function hosts(row: CustomDomainRow): string[] {
  return row.aliasDomain ? [row.domain, row.aliasDomain] : [row.domain];
}

function references(ingress: V1Ingress, name: string): boolean {
  const names = [...(ingress.spec?.rules ?? []).map(rule => rule.host), ...(ingress.spec?.tls ?? []).flatMap(item => item.hosts ?? [])];
  return names.some(value => {
    const host = value?.toLowerCase();
    if (!host) return false;
    return host === name || (host.startsWith('*.') && name.split('.').slice(1).join('.') === host.slice(2));
  });
}

function ownedByApp(resource: RouteObject, login: string): boolean {
  return resource.metadata?.annotations?.[tracking]?.split(':')[0] === `swkoo-user-${login}`;
}

function redirect(row: CustomDomainRow) {
  const primary = row.primaryHost ?? row.domain;
  const secondary = primary === row.domain ? row.aliasDomain! : row.domain;
  const escape = (host: string) => host.replace(/\./g, '\\.');
  return {
    regex: `^(?:http://${escape(primary)}|https?://${escape(secondary)})(?::[0-9]+)?/(.*)$`,
    replacement: `https://${primary}/\${1}`,
    permanent: true,
  };
}

function middlewareReference(namespace: string, name: string): string {
  return `${namespace}-${name}`.replace(/-{2,}/g, '-') + '@kubernetescrd';
}

function namespaceFor(row: CustomDomainRow) { return `user-${row.login}`; }

export function renderDomainPair(row: CustomDomainRow, certificateIssuer = issuer) {
  const namespace = namespaceFor(row);
  const certificateName = `${row.appName}-custom-domain-tls`;
  const middleware = `${row.appName}-canonical`;
  const rules = hosts(row).map(host => ({
    host, http: { paths: [{ path: '/', pathType: 'Prefix', backend: { service: { name: row.appName, port: { number: 80 } } } }] },
  }));
  const ingresses: V1Ingress[] = ['web', 'websecure'].map(entrypoint => {
    const tls = entrypoint === 'websecure';
    return {
      apiVersion: 'networking.k8s.io/v1', kind: 'Ingress',
      metadata: { name: `${row.appName}-custom-${tls ? 'https' : 'http'}`, namespace, annotations: {
        [entrypoints]: entrypoint, [middlewares]: middlewareReference(namespace, middleware),
        ...(tls ? { [routerTls]: 'true', [clusterIssuer]: certificateIssuer } : {}),
      } },
      spec: { ingressClassName: 'traefik', rules, ...(tls ? { tls: [{ hosts: hosts(row), secretName: certificateName }] } : {}) },
    };
  });
  const redirectMiddleware: Middleware = {
    apiVersion: 'traefik.io/v1alpha1', kind: 'Middleware',
    metadata: { name: middleware, namespace }, spec: { redirectRegex: redirect(row) },
  };
  return { certificateName, resources: [redirectMiddleware, ...ingresses] };
}

export function serializeDomainRoutes(resources: RouteObject[]): string {
  return resources.map(object => JSON.stringify(object, null, 2)).join('\n---\n') + '\n';
}

@Injectable()
export class DomainRoutes {
  constructor(private readonly kube: KubeClient) {}

  private async matching(row: CustomDomainRow): Promise<V1Ingress[]> {
    if (!this.kube.networking || !this.kube.custom) throw new ServiceUnavailableException('도메인 라우팅을 확인할 수 없습니다.');
    const [ingresses, traefik] = await Promise.all([
      this.kube.networking.listIngressForAllNamespaces(),
      this.kube.custom.listClusterCustomObject({ group: 'traefik.io', version: 'v1alpha1', plural: 'ingressroutes' }),
    ]).catch(() => { throw new ServiceUnavailableException('도메인 라우팅을 확인할 수 없습니다.'); });
    const routes = traefik as { items: { spec?: { routes?: { match: string }[] } }[] };
    const names = hosts(row);
    // This installation uses Ingress for managed domains. Treat overlapping
    // literal hosts and unreviewed regex-based routes as reserved.
    if (routes.items.some(item => item.spec?.routes?.some(route =>
      /\bHostRegexp\s*\(/i.test(route.match) ||
      [...route.match.matchAll(/\bHost\s*\(([^)]*)\)/gi)].some(call =>
        [...call[1].matchAll(/[`"]([^`"]+)[`"]/g)].some(match => names.includes(match[1].toLowerCase())))
    ))) throw this.conflict();
    return ingresses.items.filter(o => names.some(name => references(o, name)));
  }

  async assertAvailable(row: CustomDomainRow, managedNames: string[] = []): Promise<void> {
    const namespace = namespaceFor(row);
    if ((await this.matching(row)).some(route => route.metadata?.namespace !== namespace ||
        !managedNames.includes(route.metadata.name!) || !ownedByApp(route, row.login))) throw this.conflict();
  }

  async prepare(row: CustomDomainRow) {
    const candidate = renderDomainPair(row);
    if (!row.importExisting) {
      const own = row.routeManifest ? candidate.resources.filter(item => item.kind === 'Ingress').map(item => item.metadata!.name!) : [];
      await this.assertAvailable(row, own);
      return candidate;
    }
    return this.importExisting(row);
  }

  private async importExisting(row: CustomDomainRow) {
    const namespace = namespaceFor(row);
    const routes = await this.matching(row);
    if (routes.length !== 2 || routes.some(route => route.metadata?.namespace !== namespace ||
      (route.metadata.annotations?.[tracking] && !ownedByApp(route, row.login)))) throw this.conflict();
    const http = routes.find(route => route.metadata?.annotations?.[entrypoints] === 'web');
    const https = routes.find(route => route.metadata?.annotations?.[entrypoints] === 'websecure');
    const ingressAnnotations = new Set([entrypoints, middlewares, routerTls, clusterIssuer, tracking, ...Object.keys(adoptionAnnotations), 'kubectl.kubernetes.io/last-applied-configuration']);
    const expected = hosts(row).sort().join(',');
    if (!http || !https || http.spec?.tls?.length || https.spec?.tls?.length !== 1 ||
        https.metadata?.annotations?.[routerTls] !== 'true' ||
        routes.some(route => route.spec?.ingressClassName !== 'traefik' || route.spec.defaultBackend ||
          Object.keys(route.metadata?.annotations ?? {}).some(key => !ingressAnnotations.has(key)) ||
          route.spec.rules?.map(rule => rule.host).sort().join(',') !== expected ||
          route.spec.rules?.some(rule => {
            const paths = rule.http?.paths;
            return paths?.length !== 1 || paths[0].path !== '/' || paths[0].pathType !== 'Prefix' ||
              paths[0].backend.service?.name !== row.appName || paths[0].backend.service?.port?.number !== 80;
          }))) throw this.conflict();
    const tls = https.spec?.tls?.[0];
    const certificateName = tls?.secretName;
    const certIssuer = https.metadata?.annotations?.[clusterIssuer];
    if (!certificateName || !certIssuer || tls.hosts?.slice().sort().join(',') !== expected) throw this.conflict();
    const ref = http.metadata?.annotations?.[middlewares];
    if (!ref || ref !== https.metadata?.annotations?.[middlewares]) throw this.conflict();
    const responses = await Promise.all([
      this.kube.getCertificate(namespace, certificateName),
      this.kube.custom!.listNamespacedCustomObject({ group: 'traefik.io', version: 'v1alpha1', plural: 'middlewares', namespace }),
    ]).catch(() => { throw new ServiceUnavailableException('기존 인증서 또는 리다이렉트를 확인하지 못했습니다.'); });
    const [cert, inventory] = responses;
    const middleware = (inventory as { items: Middleware[] }).items.find(item => middlewareReference(namespace, item.metadata.name!) === ref);
    const rule = middleware?.spec.redirectRegex;
    const legacy = `^(http://|https?://www\\.)${row.domain.replace(/\./g, '\\.')}(:[0-9]+)?/(.*)`;
    const canonical = redirect(row);
    if (!middleware || (middleware.metadata.annotations?.[tracking] && !ownedByApp(middleware, row.login)) ||
        !rule?.permanent || Object.keys(middleware.spec).length !== 1 ||
        !((rule.regex === canonical.regex && rule.replacement === canonical.replacement) ||
          (row.primaryHost === row.domain && rule.regex === legacy && rule.replacement === `https://${row.domain}/\${3}`)) ||
        !cert?.status?.conditions?.some(c => c.type === 'Ready' && c.status === 'True') ||
        !cert.metadata?.ownerReferences?.some(owner => owner.kind === 'Ingress' && owner.uid === https.metadata?.uid) ||
        cert.spec?.secretName !== certificateName || cert.spec.issuerRef?.name !== certIssuer ||
        cert.spec.issuerRef.kind !== 'ClusterIssuer' ||
        cert.spec.dnsNames?.slice().sort().join(',') !== expected) throw this.conflict();
    const metadata = (resource: RouteObject) => ({
      name: resource.metadata!.name, namespace, labels: resource.metadata?.labels, annotations: {
        ...Object.fromEntries(Object.entries(resource.metadata!.annotations ?? {}).filter(([key]) =>
          [entrypoints, middlewares, routerTls, clusterIssuer].includes(key))),
        ...adoptionAnnotations,
      },
    });
    const resources: RouteObject[] = [
      { apiVersion: 'traefik.io/v1alpha1', kind: 'Middleware', metadata: metadata(middleware), spec: middleware.spec },
      ...[http, https].map(ingress => ({
        apiVersion: 'networking.k8s.io/v1', kind: 'Ingress', metadata: metadata(ingress), spec: ingress.spec,
      })),
    ];
    return { certificateName, resources };
  }

  async current(row: CustomDomainRow): Promise<boolean> {
    const namespace = namespaceFor(row);
    const routes = row.routeManifest!.trim().split('\n---\n').map(entry => JSON.parse(entry) as RouteObject);
    const existing = await this.matching(row);
    if (existing.length !== 2 || !routes.filter(item => item.kind === 'Ingress').every(wanted => existing.some(actual =>
      actual.metadata?.namespace === namespace && actual.metadata.name === wanted.metadata?.name &&
      ownedByApp(actual, row.login)))) return false;
    const redirect = routes.find(item => item.kind === 'Middleware');
    const live = await this.kube.custom!.getNamespacedCustomObject({ group: 'traefik.io', version: 'v1alpha1',
      plural: 'middlewares', namespace, name: redirect!.metadata!.name! });
    return ownedByApp(live as Middleware, row.login);
  }

  async removed(row: CustomDomainRow): Promise<boolean> {
    return (await this.matching(row)).length === 0;
  }

  private conflict() {
    return new ConflictException({ reason: 'DOMAIN_ROUTE_CONFLICT', message: '기존 라우팅이 다른 앱과 겹치거나 안전하게 가져올 수 없는 설정입니다.' });
  }
}
