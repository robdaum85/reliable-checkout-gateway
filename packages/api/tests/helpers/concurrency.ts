/**
 * ====================================================================
 * O PROBLEMA CENTRAL DOS TESTES DE CORRIDA
 *
 * `Promise.all([f(), f()])` não garante concorrência real: a primeira
 * chamada pode terminar inteira antes de a segunda alcançar o trecho
 * crítico, e o teste passa sem nunca ter exercitado a corrida. Um teste
 * que passa por sorte é pior que nenhum — dá confiança falsa.
 *
 * Três instrumentos para tornar a corrida confiável:
 *   barrier()  — nenhum participante avança antes de todos chegarem
 *   gate()     — segura uma requisição num ponto exato do fluxo
 *   repeat()   — o escalonador é caprichoso; N iterações reduzem o falso verde
 * ====================================================================
 */

/** Solta todos os participantes no mesmo tick, depois que o N-ésimo chega. */
export function barrier(participants: number) {
  let arrived = 0;
  let open!: () => void;
  const gate = new Promise<void>((resolve) => (open = resolve));

  return async function arrive(): Promise<void> {
    if (++arrived >= participants) open();
    return gate;
  };
}

/** Portão manual: o teste decide quando a requisição segue. */
export function gate() {
  let open!: () => void;
  let reached!: () => void;
  const opened = new Promise<void>((r) => (open = r));
  const arrived = new Promise<void>((r) => (reached = r));

  return {
    /** injetado como onAfterReserve */
    hold: async () => {
      reached();
      await opened;
    },
    /** resolve quando a requisição chegou ao ponto de espera */
    waitUntilReached: () => arrived,
    release: () => open(),
  };
}

/**
 * Repete um caso N vezes. Corridas são probabilísticas; uma única
 * iteração verde não distingue "correto" de "sortudo".
 */
export async function repeat(times: number, fn: (i: number) => Promise<void>) {
  for (let i = 0; i < times; i++) await fn(i);
}

/** Conta quantas vezes cada status apareceu num lote de respostas. */
export function tally(results: { status: number }[]): Record<number, number> {
  return results.reduce<Record<number, number>>((acc, r) => {
    acc[r.status] = (acc[r.status] ?? 0) + 1;
    return acc;
  }, {});
}
