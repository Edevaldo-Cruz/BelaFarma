// BelaPed - credenciais e configuracao via variaveis de ambiente.
// Regra: NENHUMA credencial, senha, chave ou identificador de acesso
// a portal de distribuidora pode existir como literal no codigo.
// Os valores vivem apenas no .env do servidor (nunca commitado)
// ou no cofre do ambiente, e sao lidos aqui em tempo de execucao.
// - requiredEnv(name): lanca erro claro se a variavel faltar.
//   Usar para segredos (usuario, senha, secretKey) - sem fallback.
// - optionalEnv(name, fallback): usa o fallback apenas para
//   configuracao NAO-secreta (filial, cliente, condicao comercial).
//   Nunca usar fallback literal para segredo.
// - belapedCredenciais(prefixo): atalho para usuario/senha de um
//   portal, ex. belapedCredenciais BELAPED_PROFARMA le
//   BELAPED_PROFARMA_USUARIO e BELAPED_PROFARMA_SENHA.
// Rotacao obrigatoria: as credenciais que estavam como literais
// no codigo (e no historico do git) devem ser trocadas nos portais
// apos este deploy - mover para env sem trocar o valor nao basta.

const path = require('path');
try {
  require('dotenv').config({ path: path.join(__dirname, '../.env') });
} catch (_) {
  // Em ambiente Docker/produção as variáveis já podem vir injetadas via env_file
}

function requiredEnv(name) {
  const value = process.env[name];
  if (value === undefined || value === null || String(value).trim() === "") {
    throw new Error("[BelaPed] Variavel de ambiente obrigatoria ausente: " + name + ". Defina-a no .env do servidor (veja .env.example). Nenhum valor padrao e usado para credenciais.");
  }
  return String(value);
}

function optionalEnv(name, fallback) {
  const value = process.env[name];
  if (value === undefined || value === null || String(value).trim() === "") {
    return fallback;
  }
  return String(value);
}

function belapedCredenciais(prefixo) {
  return {
    usuario: requiredEnv(prefixo + "_USUARIO"),
    senha: requiredEnv(prefixo + "_SENHA"),
  };
}

module.exports = { requiredEnv, optionalEnv, belapedCredenciais };
