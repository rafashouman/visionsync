/**
 * Telefone no formato internacional, só dígitos.
 * Números com 10 ou 11 dígitos (DDD + número, sem código do país) ganham o 55 do Brasil.
 * O wa.me e o Meta exigem o código do país.
 * Sem imports de servidor: a tela também usa este arquivo.
 */
export function withCountryCode(raw: string): string {
  const digits = (raw ?? "").replace(/\D/g, "").replace(/^0+/, "")
  return digits.length === 10 || digits.length === 11 ? "55" + digits : digits
}

/** Só dígitos (ex.: "+55 (11) 99999-9999" -> "5511999999999"). */
export function normalizePhone(phone: string) {
  return (phone ?? "").replace(/\D/g, "")
}

/**
 * O mesmo celular brasileiro com e sem o nono dígito. O WhatsApp ainda identifica
 * contas antigas sem o 9, enquanto o cadastro manual costuma ter. DDD e os oito
 * dígitos finais precisam ser iguais: não aproxima números de pessoas diferentes.
 */
export function phoneVariants(phone: string): string[] {
  const long = /^55(\d{2})9([6-9]\d{7})$/.exec(phone)
  if (long) return [phone, `55${long[1]}${long[2]}`]
  const short = /^55(\d{2})([6-9]\d{7})$/.exec(phone)
  if (short) return [phone, `55${short[1]}9${short[2]}`]
  return [phone]
}
