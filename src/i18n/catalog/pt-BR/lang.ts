import type { Shape } from "../../types.js";
import type en from "../en-US/lang.js";

/** Namespace `lang` in Brazilian Portuguese. Same keys and {placeholders} as en-US. */
const ptBR: Shape<typeof en> = {
  cli: {
    description: "Mostra ou muda o idioma das respostas e da saída dos comandos",
    setDescription: "Define o idioma (en-US ou pt-BR; en e pt também valem)",
    current: "Idioma: {label}",
    sourceEnv: "Origem: a variável de ambiente WA_AGENT_LANG",
    sourceConfig: 'Origem: "language" em {path}',
    sourceDefault: "Origem: padrão (nada configurado)",
    supported: "Suportados: {list}",
    howToChange: "Mude com `wa lang set <locale>`.",
    ignored: "Valor não suportado ignorado: {value}",
    setDone: "Idioma definido para {label}.",
    envWins:
      "WA_AGENT_LANG está definida no ambiente e vale mais que o arquivo. Remova a variável para o idioma salvo valer.",
    appliedRunning: "Aplicado ao daemon em execução.",
    appliesOnStart: "O daemon não está rodando: o idioma vale quando ele iniciar.",
    reloadFailed: "Salvei, mas o daemon em execução não recarregou a configuração: {reason}",
    unknown: 'Idioma não suportado "{value}". Suportados: {list}.',
    installOption: "idioma das respostas e da saída, gravado no config.json (en-US ou pt-BR)",
  },
  chat: {
    current: "Respondo em {label}. Mude com /lang pt-BR ou /lang en-US.",
    currentEnv:
      "Respondo em {label}. A variável de ambiente WA_AGENT_LANG no Mac define isso. Mude com /lang pt-BR ou /lang en-US; fica salvo, mas a variável vale mais até ser removida.",
    switched: "A partir de agora respondo em português.",
    envWins:
      "Salvei, mas a variável de ambiente WA_AGENT_LANG no Mac vale mais, então continuo respondendo em {label}. Remova a variável para usar o idioma salvo.",
    unknown: 'Não conheço o idioma "{value}". Use um destes: {list}.',
  },
  doctor: {
    name: "Idioma",
    ok: "{label} (origem: {source})",
    sourceEnv: "variável de ambiente WA_AGENT_LANG",
    sourceConfig: 'chave "language" do config.json',
    sourceDefault: "padrão",
    ignored: "Valor(es) não suportado(s) ignorado(s): {values}. Usando {label} (origem: {source}).",
    fix: "Use um destes: {list}. Mude com `wa lang set <locale>`.",
  },
  install: {
    createdWithLanguage: "criado {path} (0600, assistente {state}, idioma {language})",
    setLanguage: "idioma={language} ajustado no config.json",
  },
};
export default ptBR;
