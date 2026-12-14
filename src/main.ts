import { NestFactory } from '@nestjs/core';
import { AppModule } from './app.module';
import { DocumentBuilder, SwaggerModule } from "@nestjs/swagger";
import { existsSync } from "fs";
import { validateEnv } from "./config/env.validation";
import { setupApp } from "./app.setup";

async function bootstrap() {
  if (existsSync(".env")) {
    process.loadEnvFile(".env");
  }
  validateEnv(process.env);

  const app = await NestFactory.create(AppModule);

  const config = new DocumentBuilder()
    .setTitle('Backend API')
    .setVersion('1.0')
    .addTag("Register", "Регистрация и подтверждение почты")
    .addTag("Authentication", "Вход, подтверждение входа, refresh и выход")
    .addTag("Health", "Liveness и readiness")
    .addTag("RBAC Roles", "Роли. Требуется rbac@manage")
    .addTag("RBAC Permissions", "Разрешения и их действия. Требуется rbac@manage")
    .addTag("RBAC Grants", "Назначения разрешений ролям. Требуется rbac@manage")
    .addTag("RBAC User Roles", "Роли конкретного пользователя. Требуется rbac@manage")
    .addTag("Users Profile", "Профиль пользователя: чтение и изменение")
    .addTag("Users Photo", "Фотография профиля: получение, загрузка и удаление")
    .addTag("Users Email Change", "Смена email с подтверждением нового адреса")
    .addTag("Users Deletion", "Удаление пользователя: self-подтверждение, административное удаление и статус")
    .addTag("Admin Users", "Административный список пользователей. Требуется users@list")
    .addCookieAuth("access_token")
    .build();

  const document = SwaggerModule.createDocument(app, config, {
    autoTagControllers: false,
  });
  SwaggerModule.setup('api/docs', app, document);

  setupApp(app);

  await app.listen(process.env.PORT ?? 3000);
}
bootstrap();
