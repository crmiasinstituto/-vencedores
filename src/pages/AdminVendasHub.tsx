/**
 * AdminVendasHub — um só item "Vendas" no menu, com uma aba para cada tela de vendas:
 *   /admin/vendas            -> Vendas (SalesDashboard)
 *   /admin/vendas-formacoes  -> Formações (AdminVendasFormacao)
 *   /admin/ingressos         -> Ingressos (Stripe) (AdminIngressos)
 *
 * Cada aba mantém o próprio endereço e a própria permissão (ver abaDe em @/lib/permissoes):
 * links antigos continuam valendo e o colaborador só vê as abas liberadas para ele.
 */

import { lazy, Suspense } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { Loader2 } from 'lucide-react';
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { podeVer } from '@/lib/permissoes';
import { usePermissoesAdmin } from '@/hooks/usePermissoesAdmin';

const SalesDashboard = lazy(() => import('./SalesDashboard'));
const AdminVendasFormacao = lazy(() => import('./AdminVendasFormacao'));
const AdminIngressos = lazy(() => import('./AdminIngressos'));

const ABAS = [
  { url: '/admin/vendas', titulo: 'Vendas', Tela: SalesDashboard },
  { url: '/admin/vendas-formacoes', titulo: 'Formações', Tela: AdminVendasFormacao },
  { url: '/admin/ingressos', titulo: 'Ingressos (Stripe)', Tela: AdminIngressos },
];

export default function AdminVendasHub() {
  const { pathname } = useLocation();
  const navigate = useNavigate();
  const { permissoes, carregando } = usePermissoesAdmin();

  const visiveis = carregando ? [] : ABAS.filter((a) => podeVer(permissoes, a.url));
  const ativa = ABAS.find((a) => a.url === pathname) ?? ABAS[0];
  const { Tela } = ativa;

  return (
    <div>
      {visiveis.length > 1 && (
        <div className="px-4 pt-4 md:px-6">
          <Tabs value={ativa.url} onValueChange={(url) => navigate(url)}>
            <TabsList>
              {visiveis.map((a) => <TabsTrigger key={a.url} value={a.url}>{a.titulo}</TabsTrigger>)}
            </TabsList>
          </Tabs>
        </div>
      )}
      <Suspense fallback={<div className="flex justify-center p-12"><Loader2 className="h-6 w-6 animate-spin" /></div>}>
        <Tela />
      </Suspense>
    </div>
  );
}
