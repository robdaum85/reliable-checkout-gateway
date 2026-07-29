import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    // Os arquivos compartilham um Postgres e cada um dá TRUNCATE no
    // beforeEach. Rodando em paralelo, um arquivo limparia a tabela
    // debaixo de outro e os testes falhariam de forma intermitente —
    // o pior tipo de suíte, porque ensina o time a reexecutar até passar.
    fileParallelism: false,
    testTimeout: 20_000,
    hookTimeout: 20_000,
    // Corridas dependem de escalonamento; uma falha esporádica aqui é
    // sinal de bug real, não de flakiness. Nunca use retry nesta suíte.
    retry: 0,
  },
});
