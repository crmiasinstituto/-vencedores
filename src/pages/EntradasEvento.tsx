/**
 * EntradasEvento — /entradas/:slug
 *
 * Página pública (em espanhol) de venda de ingressos pagos pelo Stripe, em euro.
 * O visitante escolhe o ingresso, preenche nome/e-mail/WhatsApp e vai para o checkout
 * do Stripe. Volta para cá com ?status=ok (pagou) ou ?status=cancelado.
 *
 * Evento e ingressos vêm de ingresso_eventos / ingresso_tipos (RLS: só ativos).
 * O preço cobrado é SEMPRE o do banco: a edge function ignora qualquer valor vindo daqui.
 */

import { useEffect, useMemo, useState } from 'react';
import { useParams, useSearchParams } from 'react-router-dom';
import { supabase } from '@/integrations/supabase/client';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { CalendarDays, CheckCircle2, Loader2, Lock, MapPin, Minus, Plus, XCircle } from 'lucide-react';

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
  imagem_url: string | null;
}

interface Tipo {
  id: string;
  nome: string;
  descricao: string | null;
  preco_centavos: number;
  capacidade: number | null;
  restantes: number | null;
}

function precio(centavos: number, moeda: string) {
  return new Intl.NumberFormat('es-ES', { style: 'currency', currency: moeda.toUpperCase() }).format(centavos / 100);
}

export default function EntradasEvento() {
  const { slug } = useParams<{ slug: string }>();
  const [params] = useSearchParams();
  const status = params.get('status');

  const [evento, setEvento] = useState<Evento | null>(null);
  const [tipos, setTipos] = useState<Tipo[]>([]);
  const [cargando, setCargando] = useState(true);
  const [tipoId, setTipoId] = useState('');
  const [cantidad, setCantidad] = useState(1);
  const [form, setForm] = useState({ nombre: '', email: '', telefono: '+34 ' });
  const [enviando, setEnviando] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    (async () => {
      const { data: ev } = await db
        .from('ingresso_eventos')
        .select('id, slug, titulo, descricao, local, cidade, data_evento, moeda, imagem_url')
        .eq('slug', slug)
        .eq('ativo', true)
        .maybeSingle();
      if (!ev) {
        setCargando(false);
        return;
      }
      setEvento(ev);
      const { data: ts } = await db
        .from('ingresso_tipos')
        .select('id, nome, descricao, preco_centavos, capacidade')
        .eq('evento_id', ev.id)
        .eq('ativo', true)
        .order('ordem')
        .order('preco_centavos');
      const conRestantes: Tipo[] = await Promise.all(
        (ts ?? []).map(async (t: Omit<Tipo, 'restantes'>) => {
          if (!t.capacidade) return { ...t, restantes: null };
          const { data: vendidos } = await db.rpc('ingresso_vendidos', { p_tipo_id: t.id });
          return { ...t, restantes: Math.max(0, t.capacidade - (vendidos ?? 0)) };
        }),
      );
      setTipos(conRestantes);
      const primero = conRestantes.find((t) => t.restantes !== 0);
      if (primero) setTipoId(primero.id);
      setCargando(false);
    })();
  }, [slug]);

  const tipo = useMemo(() => tipos.find((t) => t.id === tipoId) ?? null, [tipos, tipoId]);
  const maxCantidad = Math.min(10, tipo?.restantes ?? 10);

  const pagar = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');
    if (!tipo) return setError('Elige una entrada.');
    if (form.nombre.trim().length < 2) return setError('Escribe tu nombre.');
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(form.email.trim())) return setError('Revisa tu email.');
    if (form.telefono.replace(/\D/g, '').length < 8) return setError('Escribe tu WhatsApp con el prefijo del país.');

    setEnviando(true);
    const { data, error: err } = await supabase.functions.invoke('stripe-ingresso-checkout', {
      body: { tipo_id: tipo.id, quantidade: cantidad, nome: form.nombre, email: form.email, telefone: form.telefono },
    });
    if (err || !data?.url) {
      let msg: string | undefined = data?.error;
      try {
        msg = msg ?? (await (err as { context?: Response })?.context?.json())?.error;
      } catch { /* corpo não-JSON */ }
      setEnviando(false);
      return setError(msg ?? 'No pudimos abrir el pago. Inténtalo de nuevo.');
    }
    window.location.href = data.url;
  };

  if (cargando) {
    return <div className="flex min-h-screen items-center justify-center bg-neutral-950"><Loader2 className="h-8 w-8 animate-spin text-white" /></div>;
  }

  if (!evento) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-neutral-950 p-6 text-center text-white">
        <div>
          <h1 className="text-2xl font-bold">Evento no disponible</h1>
          <p className="mt-2 text-neutral-400">Las entradas para este evento no están a la venta.</p>
        </div>
      </div>
    );
  }

  const fecha = evento.data_evento
    ? new Date(evento.data_evento).toLocaleString('es-ES', { weekday: 'long', day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit', timeZone: 'Europe/Madrid' })
    : null;
  const fechaTexto = fecha ? fecha.charAt(0).toUpperCase() + fecha.slice(1) : null;

  return (
    <div className="min-h-screen bg-neutral-950 text-white">
      <div className="mx-auto max-w-xl px-5 py-10">
        {evento.imagem_url && <img src={evento.imagem_url} alt="" className="mb-6 aspect-video w-full rounded-xl object-cover" />}
        <h1 className="text-3xl font-bold leading-tight">{evento.titulo}</h1>
        <div className="mt-3 space-y-1 text-neutral-300">
          {fechaTexto && <p className="flex items-center gap-2"><CalendarDays className="h-4 w-4" /> {fechaTexto}</p>}
          {(evento.local || evento.cidade) && (
            <p className="flex items-center gap-2"><MapPin className="h-4 w-4" /> {[evento.local, evento.cidade].filter(Boolean).join(' · ')}</p>
          )}
        </div>
        {evento.descricao && <p className="mt-4 whitespace-pre-line text-neutral-300">{evento.descricao}</p>}

        {status === 'ok' && (
          <div className="mt-6 flex gap-3 rounded-xl border border-emerald-500/40 bg-emerald-500/10 p-4">
            <CheckCircle2 className="h-6 w-6 shrink-0 text-emerald-400" />
            <div>
              <p className="font-semibold">¡Pago recibido! Tu entrada está confirmada.</p>
              <p className="text-sm text-neutral-300">Te enviamos el recibo por email. Nos vemos en el evento.</p>
            </div>
          </div>
        )}
        {status === 'cancelado' && (
          <div className="mt-6 flex gap-3 rounded-xl border border-amber-500/40 bg-amber-500/10 p-4">
            <XCircle className="h-6 w-6 shrink-0 text-amber-400" />
            <p className="text-sm">El pago no se completó. Puedes intentarlo de nuevo cuando quieras.</p>
          </div>
        )}

        {status !== 'ok' && (
          <form onSubmit={pagar} className="mt-8 space-y-6">
            <div className="space-y-3">
              <h2 className="text-lg font-semibold">Elige tu entrada</h2>
              {tipos.length === 0 && <p className="text-neutral-400">No hay entradas disponibles ahora mismo.</p>}
              {tipos.map((t) => {
                const agotado = t.restantes === 0;
                const activo = t.id === tipoId;
                return (
                  <button
                    key={t.id}
                    type="button"
                    disabled={agotado}
                    onClick={() => { setTipoId(t.id); setCantidad(1); }}
                    className={`flex w-full items-center justify-between rounded-xl border p-4 text-left transition ${
                      activo ? 'border-white bg-white/10' : 'border-white/15 hover:border-white/40'
                    } ${agotado ? 'cursor-not-allowed opacity-40' : ''}`}
                  >
                    <div>
                      <p className="font-semibold">{t.nome}</p>
                      {t.descricao && <p className="text-sm text-neutral-400">{t.descricao}</p>}
                      {agotado && <p className="text-sm text-red-400">Agotado</p>}
                      {!agotado && t.restantes !== null && t.restantes <= 20 && <p className="text-sm text-amber-400">Quedan {t.restantes}</p>}
                    </div>
                    <p className="text-xl font-bold">{precio(t.preco_centavos, evento.moeda)}</p>
                  </button>
                );
              })}
            </div>

            {tipo && (
              <>
                <div className="flex items-center justify-between">
                  <Label className="text-base">Cantidad</Label>
                  <div className="flex items-center gap-3">
                    <Button type="button" size="icon" variant="secondary" disabled={cantidad <= 1} onClick={() => setCantidad((c) => c - 1)}><Minus className="h-4 w-4" /></Button>
                    <span className="w-6 text-center text-lg font-semibold">{cantidad}</span>
                    <Button type="button" size="icon" variant="secondary" disabled={cantidad >= maxCantidad} onClick={() => setCantidad((c) => c + 1)}><Plus className="h-4 w-4" /></Button>
                  </div>
                </div>

                <div className="space-y-3">
                  <h2 className="text-lg font-semibold">Tus datos</h2>
                  <div className="space-y-1.5">
                    <Label htmlFor="nombre">Nombre y apellidos</Label>
                    <Input id="nombre" autoComplete="name" value={form.nombre} onChange={(e) => setForm((f) => ({ ...f, nombre: e.target.value }))} className="border-white/20 bg-white/5 text-white" />
                  </div>
                  <div className="space-y-1.5">
                    <Label htmlFor="email">Email</Label>
                    <Input id="email" type="email" autoComplete="email" value={form.email} onChange={(e) => setForm((f) => ({ ...f, email: e.target.value }))} className="border-white/20 bg-white/5 text-white" />
                  </div>
                  <div className="space-y-1.5">
                    <Label htmlFor="tel">WhatsApp</Label>
                    <Input id="tel" type="tel" autoComplete="tel" value={form.telefono} onChange={(e) => setForm((f) => ({ ...f, telefono: e.target.value }))} placeholder="+34 612 345 678" className="border-white/20 bg-white/5 text-white" />
                  </div>
                </div>

                {error && <p className="rounded-md bg-red-500/15 p-3 text-sm text-red-300">{error}</p>}

                <Button type="submit" size="lg" className="w-full bg-white text-base text-black hover:bg-neutral-200" disabled={enviando}>
                  {enviando ? <Loader2 className="mr-2 h-5 w-5 animate-spin" /> : <Lock className="mr-2 h-4 w-4" />}
                  Pagar {precio(tipo.preco_centavos * cantidad, evento.moeda)}
                </Button>
                <p className="text-center text-xs text-neutral-500">Pago seguro con Stripe · Tarjeta, Apple Pay y Google Pay</p>
              </>
            )}
          </form>
        )}
      </div>
    </div>
  );
}
