/** Namespace `fileSecrets`: o cofre de segredos em arquivo, usado onde não há chaveiro do sistema (Linux, WSL2). */
export default {
  storageNotice:
    "Aviso: neste sistema os segredos (semente do autenticador, chave do banco, chave do 9router) ficam em arquivos protegidos só por permissões (modo 0600, em {dir}). Eles NÃO são criptografados em repouso, e qualquer processo do seu usuário consegue lê-los. Mantenha o diretório de estado no disco do Linux, não em /mnt/c.",
  storage: {
    doctorName: "armazenamento de segredos",
    keychain: "Os segredos ficam no Keychain do macOS.",
    file: "Os segredos ficam em arquivos em {dir}, protegidos só por permissões (sem criptografia em repouso).",
    dirMissing: "O diretório de segredos ainda não existe (é criado quando o primeiro segredo é salvo).",
    dirOk: "O diretório de segredos está com modo 0700.",
    dirOpen:
      "O diretório de segredos {dir} está mais aberto que 0700 (modo {mode}); é corrigido na próxima gravação.",
    filesOk: "Os arquivos de segredo estão com modo 0600.",
    fileOpen:
      "O arquivo de segredo {name} está mais aberto que 0600 (modo {mode}); é corrigido na próxima leitura.",
    windowsMount:
      "O diretório de segredos está num disco do Windows (/mnt/c): lá as permissões não valem. Mova o diretório de estado para o disco do Linux.",
  },
} as const;
