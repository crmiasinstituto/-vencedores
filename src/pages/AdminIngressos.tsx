/**
 * AdminIngressos — /admin/ingressos
 *
 * Ingressos pagos pelo Stripe (em euro). Aqui o admin:
 *  - cadastra o evento (vira a página pública /entradas/:slug);
 *  - cria e edita os ingressos e seus preços;
 *  - gera cobranças manuais com valor livre (link do Stripe para mandar ao cliente);
 *  - acompanha os pedidos (pendente, pago, expirado, reembolsado).
 *
 * A cobrança é criada pela edge function stripe-ingresso-checkout. Valor diferente do
 * cadastrado só passa se o usuário logado for admin (checado no servidor).
 */

import { useCallback, useEffect, useMemo, useState } from 'react';
import { supabase } from '@/integrations/supabase/client';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
import { Badge } from '@/components/ui/badge';
import { Switch } from '@/components/ui/switch';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { Copy, ExternalLink, KeyRound, Loader2, Pencil, Plus, RefreshCw, Send, Ticket } from 'lucide-react';
import { toast } from 'sonner';

// Tabelas novas ainda não estão nos tipos gerados do Supabase.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const db = supabase as any;

interface Evento {
  id: string;
  slug: string;
  titulo: string;
  descricao: string | null;
  local: string | null;
  cidade: string | null;
  data_evento: string | null;
  moeda: string;
  ativo: boolean;
}

interface Tipo {
  id: string;
  evento_id: string;
  nome: string;
  descricao: string | null;
  preco_centavos: number;
  capacidade: number | null;
  ordem: number;
  ativo: boolean;
}

interface Pedido {
  id: string;
  tipo_id: string | null;
  tipo_nome: string;
  quantidade: number;
  valor_unitario_centavos: number;
  valor_total_centavos: number;
  moeda: string;
  comprador_nome: string;
  comprador_email: string;
  comprador_telefone: string | null;
  status: 'pendente' | 'pago' | 'expirado' | 'reembolsado' | 'cancelado';
  origem: 'site' | 'admin';
  checkout_url: string | null;
  observacao: string | null;
  pago_em: string | null;
  created_at: string;
}

const STATUS_COR: Record<Pedido['status'], string> = {
  pago: 'bg-emerald-500/15 text-emerald-600 border-emerald-500/30',
  pendente: 'bg-amber-500/15 text-amber-600 border-amber-500/30',
  expirado: 'bg-muted text-muted-foreground',
  cancelado: 'bg-muted text-muted-foreground',
  reembolsado: 'bg-red-500/15 text-red-600 border-red-500/30',
};

function dinheiro(centavos: number, moeda = 'eur') {
  return new Intl.NumberFormat('es-ES', { style: 'currency', currency: moeda.toUpperCase() }).format(centavos / 100);
}

/** "25", "25,5", "25.50" -> 2550. NaN se inválido. */
function paraCentavos(texto: string): number {
  const limpo = texto.trim().replace(/\s/g, '').replace(',', '.');
  if (!/^\d+(\.\d{1,2})?$/.test(limpo)) return NaN;
  return Math.round(parseFloat(limpo) * 100);
}

function centavosParaTexto(c: number) {
  return (c / 100).toFixed(2).replace('.', ',');
}

function slugify(s: string) {
  return s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
    .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60);
}

/** ISO -> valor de <input type="datetime-local"> no fuso do navegador. */
function isoParaLocal(iso: string | null) {
  if (!iso) return '';
  const d = new Date(iso);
  const off = d.getTimezoneOffset();
  return new Date(d.getTime() - off * 60000).toISOString().slice(0, 16);
}

interface StatusStripe {
  chave: { final: string; modo: 'live' | 'test'; origem: 'tela' | 'supabase' } | null;
  webhook: { final: string; origem: 'tela' | 'supabase' } | null;
  conta: { id: string; nome: string | null; pais: string | null; moeda: string | null } | null;
  atualizado_em: string | null;
  webhook_url: string;
}

/** Lê o corpo de erro de uma edge function chamada via supabase.functions.invoke. */
async function erroDaFunction(data: unknown, error: unknown, padrao: string): Promise<string> {
  let msg = (data as { error?: string } | null)?.error;
  try {
    msg = msg ?? (await (error as { context?: Response })?.context?.json())?.error;
  } catch { /* corpo não-JSON */ }
  return msg ?? padrao;
}

/**
 * Chaves da conta Stripe em euro. A chave nunca volta para o navegador: a function devolve
 * só o final dela, o modo (real/teste) e o nome da conta, conferidos no próprio Stripe.
 */
function ConexaoStripe() {
  const [status, setStatus] = useState<StatusStripe | null>(null);
  const [carregando, setCarregando] = useState(true);
  const [editando, setEditando] = useState(false);
  const [form, setForm] = useState({ secret_key: '', webhook_secret: '' });
  const [salvando, setSalvando] = useState(false);

  const carregar = useCallback(async () => {
    setCarregando(true);
    const { data, error } = await supabase.functions.invoke('stripe-ingresso-checkout', { body: { acao: 'config_status' } });
    setCarregando(false);
    if (error || !data) return toast.error(await erroDaFunction(data, error, 'Erro ao ler a configuração do Stripe'));
    setStatus(data as StatusStripe);
    if (!(data as StatusStripe).chave || !(data as StatusStripe).webhook) setEditando(true);
  }, []);

  useEffect(() => { carregar(); }, [carregar]);

  const salvar = async () => {
    const body: Record<string, string> = { acao: 'config_salvar' };
    if (form.secret_key.trim()) body.secret_key = form.secret_key.trim();
    if (form.webhook_secret.trim()) body.webhook_secret = form.webhook_secret.trim();
    if (!body.secret_key && !body.webhook_secret) return toast.error('Cole pelo menos uma das chaves.');
    setSalvando(true);
    const { data, error } = await supabase.functions.invoke('stripe-ingresso-checkout', { body });
    setSalvando(false);
    if (error || !data?.ok) return toast.error(await erroDaFunction(data, error, 'Erro ao salvar'));
    setStatus(data as StatusStripe);
    setForm({ secret_key: '', webhook_secret: '' });
    setEditando(false);
    toast.success('Chaves do Stripe salvas');
  };

  const pronto = !!status?.chave && !!status?.webhook;

  return (
    <Card className={pronto ? '' : 'border-amber-500/50'}>
      <CardHeader className="flex flex-row items-start justify-between space-y-0">
        <div>
          <CardTitle className="flex items-center gap-2">
            <KeyRound className="h-5 w-5" /> Conexão com o Stripe
            {carregando ? <Loader2 className="h-4 w-4 animate-spin" /> : pronto
              ? <Badge variant="outline" className="border-emerald-500/30 bg-emerald-500/15 text-emerald-600">Conectado</Badge>
              : <Badge variant="outline" className="border-amber-500/30 bg-amber-500/15 text-amber-600">Falta configurar</Badge>}
          </CardTitle>
          <CardDescription>Conta Stripe que recebe em euro. As chaves ficam guardadas no servidor e não aparecem de novo aqui.</CardDescription>
        </div>
        {!editando && !carregando && <Button variant="outline" size="sm" onClick={() => setEditando(true)}>Trocar chaves</Button>}
      </CardHeader>
      <CardContent className="space-y-4">
        {status && (
          <div className="grid gap-3 text-sm md:grid-cols-3">
            <div>
              <p className="text-muted-foreground">Chave secreta</p>
              {status.chave ? (
                <p className="font-medium">
                  {status.chave.final}{' '}
                  {status.chave.modo === 'live'
                    ? <Badge variant="outline" className="ml-1">Modo real</Badge>
                    : <Badge variant="secondary" className="ml-1">Modo teste</Badge>}
                </p>
              ) : <p className="font-medium text-amber-600">Não cadastrada</p>}
            </div>
            <div>
              <p className="text-muted-foreground">Signing secret do webhook</p>
              <p className="font-medium">{status.webhook ? status.webhook.final : <span className="text-amber-600">Não cadastrado</span>}</p>
            </div>
            <div>
              <p className="text-muted-foreground">Conta</p>
              <p className="font-medium">
                {status.conta ? `${status.conta.nome ?? status.conta.id}${status.conta.pais ? ` · ${status.conta.pais}` : ''}${status.conta.moeda ? ` · ${status.conta.moeda.toUpperCase()}` : ''}` : '—'}
              </p>
            </div>
            <div className="md:col-span-3">
              <p className="text-muted-foreground">Endereço do webhook (cadastre no Stripe)</p>
              <div className="flex items-center gap-2">
                <code className="break-all rounded bg-muted px-2 py-1 text-xs">{status.webhook_url}</code>
                <Button size="sm" variant="ghost" onClick={() => { navigator.clipboard.writeText(status.webhook_url); toast.success('Copiado'); }}>
                  <Copy className="h-4 w-4" />
                </Button>
              </div>
            </div>
          </div>
        )}

        {editando && (
          <div className="space-y-3 rounded-md border p-3">
            <div className="grid gap-3 md:grid-cols-2">
              <div className="space-y-1.5">
                <Label>Chave secreta (sk_live_… ou sk_test_…)</Label>
                <Input type="password" autoComplete="off" value={form.secret_key} onChange={(e) => setForm((f) => ({ ...f, secret_key: e.target.value }))}
                  placeholder={status?.chave ? `Atual: ${status.chave.final} (deixe vazio para manter)` : 'sk_live_...'} />
                <p className="text-xs text-muted-foreground">Stripe → Developers → API keys → Secret key.</p>
              </div>
              <div className="space-y-1.5">
                <Label>Signing secret do webhook (whsec_…)</Label>
                <Input type="password" autoComplete="off" value={form.webhook_secret} onChange={(e) => setForm((f) => ({ ...f, webhook_secret: e.target.value }))}
                  placeholder={status?.webhook ? `Atual: ${status.webhook.final} (deixe vazio para manter)` : 'whsec_...'} />
                <p className="text-xs text-muted-foreground">Stripe → Webhooks → seu destino → Signing secret.</p>
              </div>
            </div>
            <div className="flex justify-end gap-2">
              {pronto && <Button variant="ghost" onClick={() => { setEditando(false); setForm({ secret_key: '', webhook_secret: '' }); }}>Cancelar</Button>}
              <Button onClick={salvar} disabled={salvando}>
                {salvando && <Loader2 className="mr-1 h-4 w-4 animate-spin" />} Salvar e conferir no Stripe
              </Button>
            </div>
          </div>
        )}
      </CardContent>
    </Card>
  );
}

const EVENTO_VAZIO: Omit<Evento, 'id'> = {
  slug: '', titulo: '', descricao: '', local: '', cidade: '', data_evento: null, moeda: 'eur', ativo: true,
};

export default function AdminIngressos() {
  const [eventos, setEventos] = useState<Evento[]>([]);
  const [eventoId, setEventoId] = useState<string>('');
  const [tipos, setTipos] = useState<Tipo[]>([]);
  const [pedidos, setPedidos] = useState<Pedido[]>([]);
  const [carregando, setCarregando] = useState(true);

  // edição do evento
  const [formEvento, setFormEvento] = useState<Omit<Evento, 'id'>>(EVENTO_VAZIO);
  const [salvandoEvento, setSalvandoEvento] = useState(false);
  const [novoEvento, setNovoEvento] = useState(false);

  // edição de ingresso
  const [dialogTipo, setDialogTipo] = useState(false);
  const [tipoEditando, setTipoEditando] = useState<Tipo | null>(null);
  const [formTipo, setFormTipo] = useState({ nome: '', descricao: '', preco: '', capacidade: '', ativo: true });
  const [salvandoTipo, setSalvandoTipo] = useState(false);

  // cobrança manual
  const [cobranca, setCobranca] = useState({
    tipo_id: '', valor: '', quantidade: '1', nome: '', email: '', telefone: '+34 ', observacao: '',
  });
  const [gerando, setGerando] = useState(false);
  const [linkGerado, setLinkGerado] = useState<{ url: string; telefone: string; nome: string; total: string } | null>(null);

  const evento = useMemo(() => eventos.find((e) => e.id === eventoId) ?? null, [eventos, eventoId]);
  const linkPublico = evento ? `${window.location.origin}/entradas/${evento.slug}` : '';

  const carregarEventos = useCallback(async () => {
    const { data, error } = await db.from('ingresso_eventos').select('*').order('created_at', { ascending: false });
    if (error) {
      toast.error('Erro ao carregar eventos: ' + error.message);
      return;
    }
    setEventos(data ?? []);
    setEventoId((atual) => atual || data?.[0]?.id || '');
    if (!data?.length) setNovoEvento(true);
  }, []);

  const carregarDoEvento = useCallback(async (id: string) => {
    if (!id) {
      setTipos([]);
      setPedidos([]);
      return;
    }
    const [t, p] = await Promise.all([
      db.from('ingresso_tipos').select('*').eq('evento_id', id).order('ordem').order('created_at'),
      db.from('ingresso_pedidos').select('*').eq('evento_id', id).order('created_at', { ascending: false }).limit(500),
    ]);
    if (t.error) toast.error('Erro ao carregar ingressos: ' + t.error.message);
    if (p.error) toast.error('Erro ao carregar pedidos: ' + p.error.message);
    setTipos(t.data ?? []);
    setPedidos(p.data ?? []);
  }, []);

  useEffect(() => {
    carregarEventos().finally(() => setCarregando(false));
  }, [carregarEventos]);

  useEffect(() => {
    carregarDoEvento(eventoId);
    if (evento) {
      const { id: _id, ...resto } = evento;
      setFormEvento(resto);
      setNovoEvento(false);
    }
    setLinkGerado(null);
  }, [eventoId, evento, carregarDoEvento]);

  // --- Evento --------------------------------------------------------------------------
  const salvarEvento = async () => {
    if (!formEvento.titulo.trim()) return toast.error('Informe o nome do evento.');
    const slug = slugify(formEvento.slug || formEvento.titulo);
    if (!slug) return toast.error('Endereço da página inválido.');
    setSalvandoEvento(true);
    const payload = {
      ...formEvento,
      slug,
      titulo: formEvento.titulo.trim(),
      data_evento: formEvento.data_evento || null,
      updated_at: new Date().toISOString(),
    };
    const res = novoEvento
      ? await db.from('ingresso_eventos').insert(payload).select().single()
      : await db.from('ingresso_eventos').update(payload).eq('id', eventoId).select().single();
    setSalvandoEvento(false);
    if (res.error) {
      const msg = res.error.code === '23505' ? 'Já existe um evento com esse endereço.' : res.error.message;
      return toast.error('Erro ao salvar: ' + msg);
    }
    toast.success('Evento salvo');
    setNovoEvento(false);
    await carregarEventos();
    setEventoId(res.data.id);
  };

  const comecarNovoEvento = () => {
    setNovoEvento(true);
    setFormEvento(EVENTO_VAZIO);
  };

  // --- Ingressos -----------------------------------------------------------------------
  const abrirTipo = (t: Tipo | null) => {
    setTipoEditando(t);
    setFormTipo(t
      ? { nome: t.nome, descricao: t.descricao ?? '', preco: centavosParaTexto(t.preco_centavos), capacidade: t.capacidade ? String(t.capacidade) : '', ativo: t.ativo }
      : { nome: '', descricao: '', preco: '', capacidade: '', ativo: true });
    setDialogTipo(true);
  };

  const salvarTipo = async () => {
    const preco = paraCentavos(formTipo.preco);
    if (!formTipo.nome.trim()) return toast.error('Informe o nome do ingresso.');
    if (!Number.isFinite(preco) || preco < 50) return toast.error('Preço inválido (mínimo 0,50).');
    const capacidade = formTipo.capacidade.trim() ? parseInt(formTipo.capacidade, 10) : null;
    if (capacidade !== null && (!Number.isFinite(capacidade) || capacidade < 1)) return toast.error('Capacidade inválida.');

    setSalvandoTipo(true);
    const payload = {
      evento_id: eventoId,
      nome: formTipo.nome.trim(),
      descricao: formTipo.descricao.trim() || null,
      preco_centavos: preco,
      capacidade,
      ativo: formTipo.ativo,
      updated_at: new Date().toISOString(),
      ...(tipoEditando ? {} : { ordem: tipos.length }),
    };
    const res = tipoEditando
      ? await db.from('ingresso_tipos').update(payload).eq('id', tipoEditando.id)
      : await db.from('ingresso_tipos').insert(payload);
    setSalvandoTipo(false);
    if (res.error) return toast.error('Erro ao salvar ingresso: ' + res.error.message);
    toast.success('Ingresso salvo');
    setDialogTipo(false);
    carregarDoEvento(eventoId);
  };

  const vendidosPorTipo = useMemo(() => {
    const m = new Map<string, number>();
    for (const p of pedidos) if (p.status === 'pago' && p.tipo_id) m.set(p.tipo_id, (m.get(p.tipo_id) ?? 0) + p.quantidade);
    return m;
  }, [pedidos]);

  // --- Cobrança ------------------------------------------------------------------------
  const escolherTipoCobranca = (id: string) => {
    const t = tipos.find((x) => x.id === id);
    setCobranca((c) => ({ ...c, tipo_id: id, valor: t ? centavosParaTexto(t.preco_centavos) : c.valor }));
  };

  const gerarCobranca = async () => {
    const valor = paraCentavos(cobranca.valor);
    const quantidade = parseInt(cobranca.quantidade, 10);
    if (!cobranca.tipo_id) return toast.error('Escolha o ingresso.');
    if (!Number.isFinite(valor) || valor < 50) return toast.error('Valor inválido (mínimo 0,50).');
    if (!Number.isFinite(quantidade) || quantidade < 1 || quantidade > 20) return toast.error('Quantidade de 1 a 20.');

    setGerando(true);
    setLinkGerado(null);
    const { data, error } = await supabase.functions.invoke('stripe-ingresso-checkout', {
      body: {
        tipo_id: cobranca.tipo_id,
        quantidade,
        valor_unitario_centavos: valor,
        nome: cobranca.nome,
        email: cobranca.email,
        telefone: cobranca.telefone,
        observacao: cobranca.observacao || null,
      },
    });
    setGerando(false);

    if (error || !data?.url) {
      return toast.error(await erroDaFunction(data, error, 'Erro ao gerar cobrança'));
    }

    setLinkGerado({
      url: data.url,
      telefone: cobranca.telefone.replace(/\D/g, ''),
      nome: cobranca.nome.split(' ')[0],
      total: dinheiro(valor * quantidade, evento?.moeda),
    });
    toast.success('Cobrança gerada');
    setCobranca((c) => ({ ...c, nome: '', email: '', telefone: '+34 ', observacao: '', quantidade: '1' }));
    carregarDoEvento(eventoId);
  };

  const copiar = (texto: string) => {
    navigator.clipboard.writeText(texto);
    toast.success('Copiado');
  };

  const mensagemWhats = (nome: string, total: string, url: string) =>
    `Hola ${nome}! Aquí tienes el enlace para pagar tu entrada para ${evento?.titulo ?? 'el evento'} (${total}):\n\n${url}\n\nCualquier duda, aquí estoy.`;

  // --- Resumo --------------------------------------------------------------------------
  const resumo = useMemo(() => {
    const pagos = pedidos.filter((p) => p.status === 'pago');
    return {
      ingressos: pagos.reduce((s, p) => s + p.quantidade, 0),
      receita: pagos.reduce((s, p) => s + p.valor_total_centavos, 0),
      pendentes: pedidos.filter((p) => p.status === 'pendente').length,
    };
  }, [pedidos]);

  if (carregando) {
    return <div className="flex justify-center p-12"><Loader2 className="h-6 w-6 animate-spin" /></div>;
  }

  return (
    <div className="space-y-6 p-4 md:p-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="flex items-center gap-2 text-2xl font-bold"><Ticket className="h-6 w-6" /> Ingressos (Stripe)</h1>
          <p className="text-sm text-muted-foreground">Venda de ingressos em euro. Os compradores caem no quadro “Ingressos (Stripe)” do CRM.</p>
        </div>
        <div className="flex items-center gap-2">
          {eventos.length > 0 && (
            <Select value={novoEvento ? '' : eventoId} onValueChange={setEventoId}>
              <SelectTrigger className="w-64"><SelectValue placeholder="Escolha o evento" /></SelectTrigger>
              <SelectContent>
                {eventos.map((e) => <SelectItem key={e.id} value={e.id}>{e.titulo}{!e.ativo && ' (inativo)'}</SelectItem>)}
              </SelectContent>
            </Select>
          )}
          <Button variant="outline" onClick={comecarNovoEvento}><Plus className="mr-1 h-4 w-4" /> Novo evento</Button>
        </div>
      </div>

      <ConexaoStripe />

      {/* Evento */}
      <Card>
        <CardHeader>
          <CardTitle>{novoEvento ? 'Novo evento' : 'Dados do evento'}</CardTitle>
          {!novoEvento && evento && (
            <CardDescription className="flex flex-wrap items-center gap-2">
              Página de venda: <a className="font-mono text-primary underline" href={linkPublico} target="_blank" rel="noreferrer">{linkPublico}</a>
              <Button size="sm" variant="ghost" onClick={() => copiar(linkPublico)}><Copy className="h-4 w-4" /></Button>
            </CardDescription>
          )}
        </CardHeader>
        <CardContent className="grid gap-4 md:grid-cols-2">
          <div className="space-y-1.5">
            <Label>Nome do evento</Label>
            <Input
              value={formEvento.titulo}
              onChange={(e) => setFormEvento((f) => ({ ...f, titulo: e.target.value, slug: novoEvento ? slugify(e.target.value) : f.slug }))}
              placeholder="Ex.: + que Vencedores Madrid"
            />
          </div>
          <div className="space-y-1.5">
            <Label>Endereço da página (/entradas/…)</Label>
            <Input value={formEvento.slug} onChange={(e) => setFormEvento((f) => ({ ...f, slug: slugify(e.target.value) }))} placeholder="madrid-2027" />
          </div>
          <div className="space-y-1.5">
            <Label>Data e hora</Label>
            <Input
              type="datetime-local"
              value={isoParaLocal(formEvento.data_evento)}
              onChange={(e) => setFormEvento((f) => ({ ...f, data_evento: e.target.value ? new Date(e.target.value).toISOString() : null }))}
            />
          </div>
          <div className="grid grid-cols-2 gap-3">
            <div className="space-y-1.5">
              <Label>Local</Label>
              <Input value={formEvento.local ?? ''} onChange={(e) => setFormEvento((f) => ({ ...f, local: e.target.value }))} placeholder="Hotel / espaço" />
            </div>
            <div className="space-y-1.5">
              <Label>Cidade</Label>
              <Input value={formEvento.cidade ?? ''} onChange={(e) => setFormEvento((f) => ({ ...f, cidade: e.target.value }))} placeholder="Madrid" />
            </div>
          </div>
          <div className="space-y-1.5 md:col-span-2">
            <Label>Descrição (aparece na página, em espanhol)</Label>
            <Textarea rows={3} value={formEvento.descricao ?? ''} onChange={(e) => setFormEvento((f) => ({ ...f, descricao: e.target.value }))} />
          </div>
          <div className="flex items-center gap-2">
            <Switch checked={formEvento.ativo} onCheckedChange={(v) => setFormEvento((f) => ({ ...f, ativo: v }))} />
            <Label>Vendas abertas na página pública</Label>
          </div>
          <div className="flex justify-end gap-2">
            {novoEvento && eventos.length > 0 && (
              <Button variant="ghost" onClick={() => { setNovoEvento(false); if (evento) { const { id: _id, ...r } = evento; setFormEvento(r); } }}>Cancelar</Button>
            )}
            <Button onClick={salvarEvento} disabled={salvandoEvento}>
              {salvandoEvento && <Loader2 className="mr-1 h-4 w-4 animate-spin" />} Salvar evento
            </Button>
          </div>
        </CardContent>
      </Card>

      {!novoEvento && evento && (
        <>
          {/* Resumo */}
          <div className="grid gap-4 sm:grid-cols-3">
            <Card><CardContent className="pt-6"><p className="text-sm text-muted-foreground">Ingressos pagos</p><p className="text-2xl font-bold">{resumo.ingressos}</p></CardContent></Card>
            <Card><CardContent className="pt-6"><p className="text-sm text-muted-foreground">Receita</p><p className="text-2xl font-bold">{dinheiro(resumo.receita, evento.moeda)}</p></CardContent></Card>
            <Card><CardContent className="pt-6"><p className="text-sm text-muted-foreground">Cobranças pendentes</p><p className="text-2xl font-bold">{resumo.pendentes}</p></CardContent></Card>
          </div>

          {/* Ingressos */}
          <Card>
            <CardHeader className="flex flex-row items-center justify-between space-y-0">
              <div>
                <CardTitle>Ingressos à venda</CardTitle>
                <CardDescription>O preço daqui é o cobrado na página pública. Pode alterar quando quiser.</CardDescription>
              </div>
              <Button onClick={() => abrirTipo(null)}><Plus className="mr-1 h-4 w-4" /> Novo ingresso</Button>
            </CardHeader>
            <CardContent>
              {tipos.length === 0 ? (
                <p className="py-6 text-center text-sm text-muted-foreground">Nenhum ingresso ainda. Crie, por exemplo, um de 10 € e outro de 25 €.</p>
              ) : (
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>Ingresso</TableHead>
                      <TableHead>Preço</TableHead>
                      <TableHead>Vendidos</TableHead>
                      <TableHead>Status</TableHead>
                      <TableHead />
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {tipos.map((t) => (
                      <TableRow key={t.id}>
                        <TableCell>
                          <p className="font-medium">{t.nome}</p>
                          {t.descricao && <p className="text-xs text-muted-foreground">{t.descricao}</p>}
                        </TableCell>
                        <TableCell>{dinheiro(t.preco_centavos, evento.moeda)}</TableCell>
                        <TableCell>{vendidosPorTipo.get(t.id) ?? 0}{t.capacidade ? ` / ${t.capacidade}` : ''}</TableCell>
                        <TableCell>{t.ativo ? <Badge variant="outline">À venda</Badge> : <Badge variant="secondary">Pausado</Badge>}</TableCell>
                        <TableCell className="text-right">
                          <Button size="sm" variant="ghost" onClick={() => abrirTipo(t)}><Pencil className="h-4 w-4" /></Button>
                        </TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              )}
            </CardContent>
          </Card>

          {/* Gerar cobrança */}
          <Card>
            <CardHeader>
              <CardTitle>Gerar cobrança</CardTitle>
              <CardDescription>Cria um link de pagamento do Stripe para um cliente. O valor vem do ingresso, mas você pode mudar. O link vale por 23 horas.</CardDescription>
            </CardHeader>
            <CardContent className="space-y-4">
              <div className="grid gap-4 md:grid-cols-4">
                <div className="space-y-1.5 md:col-span-2">
                  <Label>Ingresso</Label>
                  <Select value={cobranca.tipo_id} onValueChange={escolherTipoCobranca}>
                    <SelectTrigger><SelectValue placeholder="Escolha" /></SelectTrigger>
                    <SelectContent>
                      {tipos.map((t) => <SelectItem key={t.id} value={t.id}>{t.nome} — {dinheiro(t.preco_centavos, evento.moeda)}</SelectItem>)}
                    </SelectContent>
                  </Select>
                </div>
                <div className="space-y-1.5">
                  <Label>Valor unitário ({evento.moeda.toUpperCase()})</Label>
                  <Input inputMode="decimal" value={cobranca.valor} onChange={(e) => setCobranca((c) => ({ ...c, valor: e.target.value }))} placeholder="25,00" />
                </div>
                <div className="space-y-1.5">
                  <Label>Quantidade</Label>
                  <Input type="number" min={1} max={20} value={cobranca.quantidade} onChange={(e) => setCobranca((c) => ({ ...c, quantidade: e.target.value }))} />
                </div>
                <div className="space-y-1.5">
                  <Label>Nome do cliente</Label>
                  <Input value={cobranca.nome} onChange={(e) => setCobranca((c) => ({ ...c, nome: e.target.value }))} />
                </div>
                <div className="space-y-1.5">
                  <Label>E-mail</Label>
                  <Input type="email" value={cobranca.email} onChange={(e) => setCobranca((c) => ({ ...c, email: e.target.value }))} />
                </div>
                <div className="space-y-1.5">
                  <Label>WhatsApp (com código do país)</Label>
                  <Input value={cobranca.telefone} onChange={(e) => setCobranca((c) => ({ ...c, telefone: e.target.value }))} placeholder="+34 612 345 678" />
                </div>
                <div className="space-y-1.5">
                  <Label>Observação (interna)</Label>
                  <Input value={cobranca.observacao} onChange={(e) => setCobranca((c) => ({ ...c, observacao: e.target.value }))} placeholder="Ex.: desconto grupo" />
                </div>
              </div>
              <div className="flex flex-wrap items-center justify-between gap-3">
                <p className="text-sm text-muted-foreground">
                  Total: <strong>{(() => {
                    const v = paraCentavos(cobranca.valor);
                    const q = parseInt(cobranca.quantidade, 10);
                    return Number.isFinite(v) && Number.isFinite(q) ? dinheiro(v * q, evento.moeda) : '—';
                  })()}</strong>
                </p>
                <Button onClick={gerarCobranca} disabled={gerando || tipos.length === 0}>
                  {gerando && <Loader2 className="mr-1 h-4 w-4 animate-spin" />} Gerar link de pagamento
                </Button>
              </div>

              {linkGerado && (
                <div className="space-y-2 rounded-md border border-emerald-500/40 bg-emerald-500/5 p-3">
                  <p className="text-sm font-medium">Link pronto ({linkGerado.total})</p>
                  <div className="flex flex-wrap items-center gap-2">
                    <Input readOnly value={linkGerado.url} className="font-mono text-xs" />
                    <Button size="sm" variant="outline" onClick={() => copiar(linkGerado.url)}><Copy className="mr-1 h-4 w-4" /> Copiar</Button>
                    <Button size="sm" asChild>
                      <a href={`https://wa.me/${linkGerado.telefone}?text=${encodeURIComponent(mensagemWhats(linkGerado.nome, linkGerado.total, linkGerado.url))}`} target="_blank" rel="noreferrer">
                        <Send className="mr-1 h-4 w-4" /> WhatsApp
                      </a>
                    </Button>
                  </div>
                </div>
              )}
            </CardContent>
          </Card>

          {/* Pedidos */}
          <Card>
            <CardHeader className="flex flex-row items-center justify-between space-y-0">
              <CardTitle>Pedidos</CardTitle>
              <Button size="sm" variant="ghost" onClick={() => carregarDoEvento(eventoId)}><RefreshCw className="h-4 w-4" /></Button>
            </CardHeader>
            <CardContent>
              {pedidos.length === 0 ? (
                <p className="py-6 text-center text-sm text-muted-foreground">Nenhum pedido ainda.</p>
              ) : (
                <div className="overflow-x-auto">
                  <Table>
                    <TableHeader>
                      <TableRow>
                        <TableHead>Data</TableHead>
                        <TableHead>Cliente</TableHead>
                        <TableHead>Ingresso</TableHead>
                        <TableHead>Total</TableHead>
                        <TableHead>Origem</TableHead>
                        <TableHead>Status</TableHead>
                        <TableHead />
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {pedidos.map((p) => (
                        <TableRow key={p.id}>
                          <TableCell className="whitespace-nowrap text-xs">{new Date(p.pago_em ?? p.created_at).toLocaleString('pt-BR', { dateStyle: 'short', timeStyle: 'short' })}</TableCell>
                          <TableCell>
                            <p className="font-medium">{p.comprador_nome}</p>
                            <p className="text-xs text-muted-foreground">{p.comprador_email}{p.comprador_telefone ? ` · +${p.comprador_telefone}` : ''}</p>
                            {p.observacao && <p className="text-xs italic text-muted-foreground">{p.observacao}</p>}
                          </TableCell>
                          <TableCell>{p.quantidade}× {p.tipo_nome}</TableCell>
                          <TableCell className="whitespace-nowrap">{dinheiro(p.valor_total_centavos, p.moeda)}</TableCell>
                          <TableCell><Badge variant="secondary">{p.origem === 'admin' ? 'Admin' : 'Site'}</Badge></TableCell>
                          <TableCell><Badge variant="outline" className={STATUS_COR[p.status]}>{p.status}</Badge></TableCell>
                          <TableCell className="whitespace-nowrap text-right">
                            {p.status === 'pendente' && p.checkout_url && (
                              <>
                                <Button size="sm" variant="ghost" title="Copiar link" onClick={() => copiar(p.checkout_url!)}><Copy className="h-4 w-4" /></Button>
                                <Button size="sm" variant="ghost" title="Abrir" asChild>
                                  <a href={p.checkout_url} target="_blank" rel="noreferrer"><ExternalLink className="h-4 w-4" /></a>
                                </Button>
                              </>
                            )}
                          </TableCell>
                        </TableRow>
                      ))}
                    </TableBody>
                  </Table>
                </div>
              )}
            </CardContent>
          </Card>
        </>
      )}

      <Dialog open={dialogTipo} onOpenChange={setDialogTipo}>
        <DialogContent>
          <DialogHeader><DialogTitle>{tipoEditando ? 'Editar ingresso' : 'Novo ingresso'}</DialogTitle></DialogHeader>
          <div className="space-y-4">
            <div className="space-y-1.5">
              <Label>Nome (aparece para o cliente)</Label>
              <Input value={formTipo.nome} onChange={(e) => setFormTipo((f) => ({ ...f, nome: e.target.value }))} placeholder="Ex.: Entrada General" />
            </div>
            <div className="space-y-1.5">
              <Label>Descrição (opcional)</Label>
              <Input value={formTipo.descricao} onChange={(e) => setFormTipo((f) => ({ ...f, descricao: e.target.value }))} placeholder="Ex.: Incluye coffee break" />
            </div>
            <div className="grid grid-cols-2 gap-3">
              <div className="space-y-1.5">
                <Label>Preço ({evento?.moeda.toUpperCase() ?? 'EUR'})</Label>
                <Input inputMode="decimal" value={formTipo.preco} onChange={(e) => setFormTipo((f) => ({ ...f, preco: e.target.value }))} placeholder="10,00" />
              </div>
              <div className="space-y-1.5">
                <Label>Limite de vagas (opcional)</Label>
                <Input type="number" min={1} value={formTipo.capacidade} onChange={(e) => setFormTipo((f) => ({ ...f, capacidade: e.target.value }))} placeholder="Sem limite" />
              </div>
            </div>
            <div className="flex items-center gap-2">
              <Switch checked={formTipo.ativo} onCheckedChange={(v) => setFormTipo((f) => ({ ...f, ativo: v }))} />
              <Label>À venda na página pública</Label>
            </div>
          </div>
          <DialogFooter>
            <Button variant="ghost" onClick={() => setDialogTipo(false)}>Cancelar</Button>
            <Button onClick={salvarTipo} disabled={salvandoTipo}>
              {salvandoTipo && <Loader2 className="mr-1 h-4 w-4 animate-spin" />} Salvar
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
