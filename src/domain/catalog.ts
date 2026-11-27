/**
 * Catálogo de Mercado (Bloque F.1). Solo símbolos que sirven los proveedores actuales (Yahoo Finance por el
 * gráfico v8 y CoinGecko), sin claves ni costes. Los nombres sirven para enseñar y buscar antes de tener precio;
 * el precio, la variación y la minigráfica salen siempre del proveedor.
 *
 * Sin valores de Londres cotizados en peniques (GBp): la conversión actual los trataría como libras (ver
 * BALANCE_DEVELOPMENT_STATE.md, B017). Sin Taiwán (TWD no está en el tipo de cambio del BCE): TSMC va por su ADR.
 *
 * Se cotiza bajo demanda (al abrir una categoría) y se guarda en `pat_quotes`; no entra en el ciclo de 60 s de
 * los avisos, que sigue cotizando solo lo que alguien tiene, sigue o vigila.
 */

export type CatalogKind = 'stock' | 'etf' | 'index' | 'commodity' | 'fx' | 'bond' | 'reit';

export interface CatalogEntry {
  symbol: string;
  name: string;
  /** Subgrupo dentro de la categoría (p. ej. «Metales», «Energía»). */
  sub?: string;
}

export interface CatalogGroup {
  id: string;
  title: string;
  kind: CatalogKind;
  entries: CatalogEntry[];
}

const rows = (list: [string, string, string?][]): CatalogEntry[] => list.map(([symbol, name, sub]) => (sub ? { symbol, name, sub } : { symbol, name }));

export const CATALOG: CatalogGroup[] = [
  {
    id: 'us',
    title: 'Acciones de EE. UU.',
    kind: 'stock',
    entries: rows([
      ['AAPL', 'Apple'], ['MSFT', 'Microsoft'], ['NVDA', 'NVIDIA'], ['GOOGL', 'Alphabet'], ['AMZN', 'Amazon'], ['META', 'Meta'],
      ['TSLA', 'Tesla'], ['AVGO', 'Broadcom'], ['AMD', 'AMD'], ['NFLX', 'Netflix'], ['JPM', 'JPMorgan'], ['V', 'Visa'],
      ['MA', 'Mastercard'], ['BRK-B', 'Berkshire Hathaway'], ['LLY', 'Eli Lilly'], ['UNH', 'UnitedHealth'], ['XOM', 'Exxon Mobil'],
      ['KO', 'Coca-Cola'], ['PEP', 'PepsiCo'], ['COST', 'Costco'], ['WMT', 'Walmart'], ['ORCL', 'Oracle'], ['CRM', 'Salesforce'],
      ['ADBE', 'Adobe'], ['INTC', 'Intel'], ['QCOM', 'Qualcomm'], ['DIS', 'Disney'], ['NKE', 'Nike'], ['BA', 'Boeing'], ['PFE', 'Pfizer'],
    ]),
  },
  {
    id: 'eu',
    title: 'Acciones europeas',
    kind: 'stock',
    entries: rows([
      ['ASML.AS', 'ASML'], ['MC.PA', 'LVMH'], ['SAP.DE', 'SAP'], ['SIE.DE', 'Siemens'], ['OR.PA', "L'Oréal"], ['AIR.PA', 'Airbus'],
      ['NOVO-B.CO', 'Novo Nordisk'], ['NESN.SW', 'Nestlé'], ['ROG.SW', 'Roche'], ['TTE.PA', 'TotalEnergies'], ['SAN.PA', 'Sanofi'],
      ['ALV.DE', 'Allianz'], ['DTE.DE', 'Deutsche Telekom'], ['BMW.DE', 'BMW'], ['VOW3.DE', 'Volkswagen'], ['ADYEN.AS', 'Adyen'],
      ['UNA.AS', 'Unilever'], ['SHELL.AS', 'Shell'], ['AZN', 'AstraZeneca (ADR)'], ['HSBC', 'HSBC (ADR)'], ['RMS.PA', 'Hermès'], ['BNP.PA', 'BNP Paribas'],
      ['ENEL.MI', 'Enel'], ['ISP.MI', 'Intesa Sanpaolo'],
    ]),
  },
  {
    id: 'es',
    title: 'Acciones españolas',
    kind: 'stock',
    entries: rows([
      ['SAN.MC', 'Banco Santander'], ['BBVA.MC', 'BBVA'], ['ITX.MC', 'Inditex'], ['IBE.MC', 'Iberdrola'], ['TEF.MC', 'Telefónica'],
      ['REP.MC', 'Repsol'], ['CABK.MC', 'CaixaBank'], ['AENA.MC', 'Aena'], ['FER.MC', 'Ferrovial'], ['AMS.MC', 'Amadeus'], ['ELE.MC', 'Endesa'],
      ['NTGY.MC', 'Naturgy'], ['ACS.MC', 'ACS'], ['GRF.MC', 'Grifols'], ['IAG.MC', 'IAG'], ['MAP.MC', 'Mapfre'], ['SAB.MC', 'Banco Sabadell'],
      ['BKT.MC', 'Bankinter'], ['ENG.MC', 'Enagás'], ['RED.MC', 'Redeia'], ['CLNX.MC', 'Cellnex'], ['ACX.MC', 'Acerinox'], ['IDR.MC', 'Indra'],
      ['LOG.MC', 'Logista'], ['SLR.MC', 'Solaria'], ['ANA.MC', 'Acciona'], ['MTS.MC', 'ArcelorMittal'], ['FDR.MC', 'Fluidra'], ['ROVI.MC', 'Rovi'],
      ['PUIG.MC', 'Puig'],
    ]),
  },
  {
    id: 'asia',
    title: 'Acciones asiáticas',
    kind: 'stock',
    entries: rows([
      ['7203.T', 'Toyota'], ['6758.T', 'Sony'], ['9984.T', 'SoftBank Group'], ['6861.T', 'Keyence'], ['8306.T', 'Mitsubishi UFJ'],
      ['0700.HK', 'Tencent'], ['9988.HK', 'Alibaba'], ['1299.HK', 'AIA'], ['3690.HK', 'Meituan'], ['005930.KS', 'Samsung Electronics'],
      ['TSM', 'TSMC (ADR)'], ['RELIANCE.NS', 'Reliance Industries'], ['INFY.NS', 'Infosys'],
    ]),
  },
  {
    id: 'etf',
    title: 'ETF',
    kind: 'etf',
    entries: rows([
      ['VWCE.DE', 'Vanguard FTSE All-World'], ['IWDA.AS', 'iShares Core MSCI World'], ['EUNL.DE', 'iShares Core MSCI World (EUR)'],
      ['SXR8.DE', 'iShares Core S&P 500'], ['CSPX.L', 'iShares Core S&P 500 (USD)'], ['VUSA.DE', 'Vanguard S&P 500'],
      ['QDVE.DE', 'iShares S&P 500 Tecnología'], ['EQAC.DE', 'Invesco Nasdaq-100'], ['SXRV.DE', 'iShares Nasdaq 100'],
      ['IS3N.DE', 'iShares Core MSCI EM IMI'], ['EXSA.DE', 'iShares STOXX Europe 600'], ['IUSN.DE', 'iShares MSCI World Small Cap'],
      ['VHYL.AS', 'Vanguard FTSE All-World High Dividend'], ['SPY', 'SPDR S&P 500 (EE. UU.)'], ['QQQ', 'Invesco QQQ (EE. UU.)'],
      ['VOO', 'Vanguard S&P 500 (EE. UU.)'], ['VTI', 'Vanguard Total Stock Market (EE. UU.)'],
    ]),
  },
  {
    id: 'index',
    title: 'Índices',
    kind: 'index',
    entries: rows([
      ['^IBEX', 'IBEX 35', 'Europa'], ['^STOXX50E', 'Euro Stoxx 50', 'Europa'], ['^GDAXI', 'DAX', 'Europa'], ['^FCHI', 'CAC 40', 'Europa'],
      ['^FTSE', 'FTSE 100', 'Europa'], ['FTSEMIB.MI', 'FTSE MIB', 'Europa'], ['^AEX', 'AEX', 'Europa'], ['^SSMI', 'SMI', 'Europa'],
      ['^GSPC', 'S&P 500', 'América'], ['^IXIC', 'Nasdaq Composite', 'América'], ['^DJI', 'Dow Jones', 'América'], ['^RUT', 'Russell 2000', 'América'],
      ['^VIX', 'VIX (volatilidad)', 'América'], ['^N225', 'Nikkei 225', 'Asia'], ['^HSI', 'Hang Seng', 'Asia'], ['000001.SS', 'Shanghai Composite', 'Asia'],
      ['^NSEI', 'Nifty 50', 'Asia'], ['^KS11', 'KOSPI', 'Asia'],
    ]),
  },
  {
    id: 'commodity',
    title: 'Materias primas',
    kind: 'commodity',
    entries: rows([
      ['GC=F', 'Oro', 'Metales'], ['SI=F', 'Plata', 'Metales'], ['PL=F', 'Platino', 'Metales'], ['PA=F', 'Paladio', 'Metales'], ['HG=F', 'Cobre', 'Metales'],
      ['BZ=F', 'Petróleo Brent', 'Energía'], ['CL=F', 'Petróleo WTI', 'Energía'], ['NG=F', 'Gas natural', 'Energía'],
      ['ZW=F', 'Trigo', 'Agrícolas'], ['ZC=F', 'Maíz', 'Agrícolas'], ['ZS=F', 'Soja', 'Agrícolas'], ['KC=F', 'Café', 'Agrícolas'],
      ['CC=F', 'Cacao', 'Agrícolas'], ['SB=F', 'Azúcar', 'Agrícolas'],
    ]),
  },
  {
    id: 'fx',
    title: 'Divisas',
    kind: 'fx',
    entries: rows([
      ['EURUSD=X', 'Euro / Dólar'], ['EURGBP=X', 'Euro / Libra'], ['EURJPY=X', 'Euro / Yen'], ['EURCHF=X', 'Euro / Franco suizo'],
      ['EURCNY=X', 'Euro / Yuan'], ['EURMXN=X', 'Euro / Peso mexicano'], ['GBPUSD=X', 'Libra / Dólar'], ['USDJPY=X', 'Dólar / Yen'],
    ]),
  },
  {
    id: 'bond',
    title: 'Bonos',
    kind: 'bond',
    entries: rows([
      ['^IRX', 'Letra EE. UU. 13 semanas', 'Rentabilidad'], ['^FVX', 'Bono EE. UU. 5 años', 'Rentabilidad'],
      ['^TNX', 'Bono EE. UU. 10 años', 'Rentabilidad'], ['^TYX', 'Bono EE. UU. 30 años', 'Rentabilidad'],
    ]),
  },
  {
    id: 'reit',
    title: 'Inmobiliario cotizado (REIT)',
    kind: 'reit',
    entries: rows([
      ['O', 'Realty Income'], ['PLD', 'Prologis'], ['AMT', 'American Tower'], ['EQIX', 'Equinix'], ['SPG', 'Simon Property'],
      ['PSA', 'Public Storage'], ['WELL', 'Welltower'], ['DLR', 'Digital Realty'], ['MRL.MC', 'Merlin Properties'], ['COL.MC', 'Inmobiliaria Colonial'],
      ['VNA.DE', 'Vonovia'],
    ]),
  },
];

export const CATALOG_GROUPS = new Map(CATALOG.map((group) => [group.id, group]));

/** Cotizaciones que no son un precio en euros: puntos de índice, tipos de cambio y rentabilidades de bonos. */
export function isRawValue(symbol: string): boolean {
  return symbol.startsWith('^') || symbol.endsWith('=X') || symbol === 'FTSEMIB.MI' || symbol === '000001.SS';
}

/** Entrada del catálogo para un símbolo (para el nombre y el subgrupo). */
export function catalogEntry(symbol: string): { group: CatalogGroup; entry: CatalogEntry } | null {
  for (const group of CATALOG) {
    const entry = group.entries.find((row) => row.symbol === symbol);
    if (entry) return { group, entry };
  }
  return null;
}

export interface MoverInput {
  key: string;
  changePct: number | null;
  fetchedAt: Date | string | null;
  error?: string | null;
}

/**
 * Mayores subidas y bajadas con datos reales: solo cotizaciones con variación, sin error y leídas hace menos de
 * `maxAgeMs`. No se rellena nada: si hay pocas, se devuelven pocas.
 */
export function movers<T extends MoverInput>(rows: T[], now: number, maxAgeMs: number, count = 5): { up: T[]; down: T[] } {
  const live = rows.filter((row) => {
    if (row.changePct == null || !Number.isFinite(row.changePct) || row.error) return false;
    const at = row.fetchedAt ? new Date(row.fetchedAt).getTime() : NaN;
    return Number.isFinite(at) && now - at <= maxAgeMs;
  });
  const up = live.filter((row) => (row.changePct as number) > 0).sort((a, b) => (b.changePct as number) - (a.changePct as number)).slice(0, count);
  const down = live.filter((row) => (row.changePct as number) < 0).sort((a, b) => (a.changePct as number) - (b.changePct as number)).slice(0, count);
  return { up, down };
}
