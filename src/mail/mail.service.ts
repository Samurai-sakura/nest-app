import { Injectable } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { createTransport, Transporter } from "nodemailer";

@Injectable()
export class MailService {
  private readonly transporter: Transporter;
  private readonly from: string;

  constructor(config: ConfigService) {
    this.transporter = createTransport({
      host: config.get("SMTP_HOST"),
      port: Number(config.get("SMTP_PORT")),
      secure: false,
    });
    this.from = config.getOrThrow("MAIL_FROM");
  }

  public async sendOtp(to: string, code: string) {
    await this.transporter.sendMail({
      from: this.from,
      to,
      subject: "Код подтверждения регистрации",
      text: `Ваш код: ${code}. Действует 10 минут.`,
    });
  }

  public async sendMagicLink(to: string, link: string) {
    await this.transporter.sendMail({
      from: this.from,
      to,
      subject: "Подтверждение регистрации",
      text: `Перейдите по ссылке, чтобы подтвердить email: ${link}\nСсылка действует 10 минут.`,
    });
  }

  public async sendLoginOtp(to: string, code: string) {
    await this.transporter.sendMail({
      from: this.from,
      to,
      subject: "Код для входа",
      text: `Ваш код для входа: ${code}. Действует 10 минут.\nЕсли вы не входили, смените пароль.`,
    });
  }

  public async sendLoginMagicLink(to: string, link: string) {
    await this.transporter.sendMail({
      from: this.from,
      to,
      subject: "Ссылка для входа",
      text: `Перейдите по ссылке, чтобы войти: ${link}\nСсылка действует 10 минут.\nЕсли вы не входили, смените пароль.`,
    });
  }

  public async sendEmailChangeOtp(to: string, code: string) {
    await this.transporter.sendMail({
      from: this.from,
      to,
      subject: "Код подтверждения нового email",
      text: `Ваш код для подтверждения нового email: ${code}. Действует 10 минут.\nЕсли вы не запрашивали смену email, просто проигнорируйте это письмо: адрес не будет привязан к аккаунту.`,
    });
  }

  public async sendEmailChangeMagicLink(to: string, link: string) {
    await this.transporter.sendMail({
      from: this.from,
      to,
      subject: "Подтверждение нового email",
      text: `Перейдите по ссылке, чтобы подтвердить новый email: ${link}\nСсылка действует 10 минут.\nЕсли вы не запрашивали смену email, просто проигнорируйте это письмо: адрес не будет привязан к аккаунту.`,
    });
  }

  public async sendDeletionOtp(to: string, code: string) {
    await this.transporter.sendMail({
      from: this.from,
      to,
      subject: "Код подтверждения удаления аккаунта",
      text: `Ваш код для подтверждения удаления аккаунта: ${code}. Действует 10 минут.\nНикому не сообщайте этот код. После подтверждения удаление необратимо.\nЕсли вы не запрашивали удаление, не вводите код и смените пароль: кто-то мог получить доступ к вашей сессии.`,
    });
  }

  public async sendDeletionMagicLink(to: string, link: string) {
    await this.transporter.sendMail({
      from: this.from,
      to,
      subject: "Подтверждение удаления аккаунта",
      text: `Перейдите по ссылке, чтобы подтвердить удаление аккаунта: ${link}\nСсылка действует 10 минут. На открывшейся странице удаление нужно подтвердить кнопкой; после подтверждения оно необратимо.\nЕсли вы не запрашивали удаление, не открывайте ссылку и смените пароль: кто-то мог получить доступ к вашей сессии.`,
    });
  }
}
