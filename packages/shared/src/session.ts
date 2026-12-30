/**
 * Sessão longa: o login que dura dias em vez de horas.
 *
 * Existe para UM caso: o usuário próprio do assistente, que trabalha no
 * AZVCHAT pelo navegador dele e não tem como digitar senha. Com o prazo
 * normal (`JWT_EXPIRES_IN`, 12h) alguém precisava entrar por ele várias
 * vezes por semana. Marcada pessoa a pessoa, pelo administrador: esticar o
 * prazo de todo mundo deixaria uma máquina esquecida aberta por um mês.
 *
 * Mora no shared porque a API assina o token com este número e a tela o
 * escreve ao lado da caixa.
 */
export const LONG_SESSION_DAYS = 30;
