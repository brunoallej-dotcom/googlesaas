import { randomUUID } from 'node:crypto';

/*
 * PostgREST em memória para as 5 tabelas de conta: o cliente supabase-js é o REAL e só o `fetch` é interceptado, então o que se testa são
 * os filtros que saem de verdade do repositório. Imita da `006` o que importa para o isolamento: linha sem conta, ligação entre contas,
 * identificador repetido e troca de dono são recusados. Nenhuma rede: qualquer outro endereço vai para `external` ou é erro.
 */
export type Row = Record<string, unknown>;
export const TENANT_TABLES = ['prospecting_campaigns', 'gmn_leads', 'gmn_audits', 'gmn_battlefield_rounds', 'gmn_battlefield_points'] as const;
export type TenantTable = (typeof TENANT_TABLES)[number];
export const FAKE_SUPABASE_URL = 'https://fake-ref.supabase.co';

interface Link { readonly column: string; readonly parent: TenantTable; readonly onDelete: 'CASCADE' | 'SET NULL' }
const LINKS: Readonly<Record<TenantTable, readonly Link[]>> = {
  prospecting_campaigns: [],
  gmn_leads: [{ column: 'campaign_id', parent: 'prospecting_campaigns', onDelete: 'CASCADE' }],
  gmn_audits: [{ column: 'lead_id', parent: 'gmn_leads', onDelete: 'CASCADE' }],
  gmn_battlefield_rounds: [
    { column: 'audit_id', parent: 'gmn_audits', onDelete: 'CASCADE' },
    { column: 'lead_id', parent: 'gmn_leads', onDelete: 'CASCADE' },
    { column: 'previous_round_id', parent: 'gmn_battlefield_rounds', onDelete: 'SET NULL' },
  ],
  gmn_battlefield_points: [{ column: 'round_id', parent: 'gmn_battlefield_rounds', onDelete: 'CASCADE' }],
};

interface Filter { readonly column: string; readonly operator: string; readonly value: string }
export interface RecordedRequest { readonly method: string; readonly table: TenantTable; readonly filters: readonly Filter[]; readonly rows: readonly Row[] }
/** Restrições de unicidade do esquema real que mudam o resultado de uma repetição. */
const UNIQUE: Partial<Record<TenantTable, readonly string[]>> = {
  gmn_leads: ['campaign_id', 'place_id'],
  gmn_battlefield_rounds: ['audit_id'],
  gmn_battlefield_points: ['round_id', 'point_index'],
};
type External = (url: string, init?: RequestInit) => Promise<Response>;

const RESERVED = new Set(['select', 'order', 'limit', 'columns']);
const listOf = (value: string): string[] => value.replace(/^\(|\)$/g, '').split(',').map((item) => item.replace(/^"|"$/g, ''));
const likePattern = (pattern: string): RegExp =>
  new RegExp(`^${pattern.replace(/\\(.)|%|[.*+?^${}()|[\]]/g, (match, escaped: string | undefined) => (escaped ? escaped.replace(/[.*+?^${}()|[\]\\]/, '\\$&') : match === '%' ? '.*' : `\\${match}`))}$`);

function matches(row: Row, { column, operator, value }: Filter): boolean {
  const cell = row[column] === null || row[column] === undefined ? null : String(row[column]);
  switch (operator) {
    case 'eq': return cell === value;
    case 'neq': return cell !== null && cell !== value;
    case 'in': return cell !== null && listOf(value).includes(cell);
    case 'not.in': return cell !== null && !listOf(value).includes(cell);
    case 'not.is': return cell !== null;
    case 'like': return cell !== null && likePattern(value).test(cell);
    default: throw new Error(`PostgREST de teste: operador não suportado: ${operator}`);
  }
}

class Refused extends Error {
  constructor(readonly status: number, readonly code: string, message: string) { super(message); }
}

export class FakePostgrest {
  readonly tables = Object.fromEntries(TENANT_TABLES.map((table) => [table, [] as Row[]])) as Record<TenantTable, Row[]>;
  readonly requests: RecordedRequest[] = [];
  /** Endereços fora do banco que o código tentou acessar. */
  readonly externalCalls: string[] = [];
  private readonly previous = { fetch: globalThis.fetch, url: process.env.NEXT_PUBLIC_SUPABASE_URL, key: process.env.SUPABASE_SERVICE_ROLE_KEY };

  /** Resposta para endereços fora do banco (ex.: Serper falso); sem ela, qualquer chamada externa é erro. */
  constructor(public external?: External) {
    process.env.NEXT_PUBLIC_SUPABASE_URL = FAKE_SUPABASE_URL;
    process.env.SUPABASE_SERVICE_ROLE_KEY = 'chave-de-servico-de-teste-0123456789';
    globalThis.fetch = ((input: string | URL | Request, init?: RequestInit) => this.handle(String(input instanceof Request ? input.url : input), init)) as typeof fetch;
  }

  restore(): void {
    globalThis.fetch = this.previous.fetch;
    for (const [name, value] of [['NEXT_PUBLIC_SUPABASE_URL', this.previous.url], ['SUPABASE_SERVICE_ROLE_KEY', this.previous.key]] as const) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }

  /** Cópia das linhas de uma conta, para provar que nada mudou nela. */
  rowsOf(organizationId: string): Record<string, Row[]> {
    return structuredClone(Object.fromEntries(TENANT_TABLES.map((table) => [table, this.tables[table].filter((row) => row.organization_id === organizationId)])));
  }

  private async handle(url: string, init?: RequestInit): Promise<Response> {
    if (!url.startsWith(`${FAKE_SUPABASE_URL}/rest/v1/`)) {
      this.externalCalls.push(url);
      if (!this.external) throw new Error(`Chamada externa inesperada: ${url}`);
      return this.external(url, init);
    }
    try {
      return this.respond(new URL(url), init);
    } catch (error) {
      if (!(error instanceof Refused)) throw error;
      return Response.json({ code: error.code, message: error.message, details: null, hint: null }, { status: error.status });
    }
  }

  private respond(url: URL, init?: RequestInit): Response {
    const table = url.pathname.split('/').pop() as TenantTable;
    if (!TENANT_TABLES.includes(table)) throw new Refused(404, 'PGRST205', `tabela fora do teste: ${table}`);
    const method = init?.method ?? 'GET';
    const headers = new Headers(init?.headers);
    const filters = [...url.searchParams].filter(([name]) => !RESERVED.has(name)).map(([column, expression]): Filter => {
      const [, operator = '', value = ''] = /^((?:not\.)?\w+)\.([\s\S]*)$/.exec(expression) ?? [];
      return { column, operator, value };
    });
    const body = init?.body ? (JSON.parse(String(init.body)) as Row | Row[]) : [];
    const sent = Array.isArray(body) ? body : [body];
    this.requests.push({ method, table, filters, rows: sent });

    if (method === 'POST') {
      this.insert(table, sent);
      return new Response(null, { status: 201 });
    }
    const found = this.tables[table].filter((row) => filters.every((filter) => matches(row, filter)));
    if (method === 'DELETE') {
      for (const row of found) this.remove(table, row);
      return new Response(null, { status: 204 });
    }
    if (method === 'PATCH') {
      const [patch = {}] = sent;
      if ('organization_id' in patch) throw new Refused(400, '55000', `O dono de uma linha de public.${table} não muda.`);
      for (const row of found) Object.assign(row, patch, { updated_at: new Date().toISOString() });
      if (!headers.get('prefer')?.includes('return=representation')) return new Response(null, { status: 204 });
    } else if (method === 'HEAD') {
      return new Response(null, { status: 200, headers: { 'content-range': `*/${found.length}` } });
    }
    return Response.json(this.shape(found, url.searchParams), { status: 200 });
  }

  private shape(found: readonly Row[], params: URLSearchParams): Row[] {
    const [column = '', direction] = (params.get('order') ?? '').split('.');
    const sign = direction === 'desc' ? -1 : 1;
    const ordered = column ? [...found].sort((a, b) => sign * (Number(a[column]) - Number(b[column]) || String(a[column]).localeCompare(String(b[column])))) : [...found];
    const select = params.get('select') ?? '*';
    const columns = select === '*' ? null : select.split(',').map((name) => name.trim());
    return ordered
      .slice(0, Number(params.get('limit') ?? ordered.length))
      .map((row) => (columns ? Object.fromEntries(columns.map((name) => [name, row[name] ?? null])) : row));
  }

  private insert(table: TenantTable, rows: readonly Row[]): void {
    const now = new Date().toISOString();
    const complete = rows.map((row): Row => ({ id: randomUUID(), created_at: now, updated_at: now, ...row }));
    for (const row of complete) {
      if (!row.organization_id) throw new Refused(400, '23502', `null value in column "organization_id" of relation "${table}"`);
      if (this.tables[table].some(({ id }) => id === row.id)) throw new Refused(409, '23505', `duplicate key value violates "${table}_pkey"`);
      const unique = UNIQUE[table];
      if (unique && [...this.tables[table], ...complete].some((other) => other !== row && unique.every((column) => other[column] === row[column]))) {
        throw new Refused(409, '23505', `duplicate key value violates unique (${unique.join(', ')}) of "${table}"`);
      }
      for (const { column, parent } of LINKS[table]) {
        const linked = row[column] ?? null;
        if (linked !== null && !this.tables[parent].some((candidate) => candidate.id === linked && candidate.organization_id === row.organization_id)) {
          throw new Refused(409, '23503', `insert or update on table "${table}" violates foreign key on (organization_id, ${column})`);
        }
      }
    }
    this.tables[table].push(...complete);
  }

  private remove(table: TenantTable, row: Row): void {
    this.tables[table] = this.tables[table].filter((candidate) => candidate !== row);
    for (const child of TENANT_TABLES) {
      for (const { column, parent, onDelete } of LINKS[child]) {
        if (parent !== table) continue;
        for (const dependent of this.tables[child].filter((candidate) => candidate[column] === row.id)) {
          if (onDelete === 'CASCADE') this.remove(child, dependent);
          else dependent[column] = null;
        }
      }
    }
  }
}
