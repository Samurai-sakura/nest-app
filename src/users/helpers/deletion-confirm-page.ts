export const DELETION_CONFIRM_PAGE_HTML = `<!doctype html>
<html lang="ru">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>Удаление аккаунта</title>
  </head>
  <body>
    <h1>Удаление аккаунта</h1>
    <p id="message">Удаление необратимо: профиль, фотография и данные аккаунта будут стёрты. Нажмите кнопку, чтобы подтвердить.</p>
    <button id="confirm" type="button">Удалить аккаунт</button>
    <script>
      const token = new URLSearchParams(location.hash.slice(1)).get("token");
      history.replaceState(null, "", location.pathname);
      const message = document.getElementById("message");
      const button = document.getElementById("confirm");
      const statusPath = location.pathname.replace(/deletion-confirm$/, "deletion-status");
      const key = Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) =>
        b.toString(16).padStart(2, "0"),
      ).join("");
      let sent = false;

      const finish = (text) => {
        message.textContent = text;
        button.hidden = true;
      };
      const retry = (text) => {
        message.textContent = text;
        button.disabled = false;
      };
      const accepted = () =>
        finish("Удаление принято. Доступ к аккаунту прекращён, данные будут стёрты в ближайшее время.");

      const acceptedEarlier = async () => {
        try {
          const response = await fetch(statusPath, {
            credentials: "omit",
            headers: { "Deletion-Receipt": key },
          });
          return response.ok;
        } catch {
          return false;
        }
      };

      if (!token) {
        finish("В ссылке нет токена. Откройте ссылку из письма.");
      }

      button.addEventListener("click", async () => {
        button.disabled = true;
        try {
          const response = await fetch(location.pathname, {
            method: "POST",
            credentials: "same-origin",
            headers: {
              "Content-Type": "application/json",
              "X-CSRF-Protection": "1",
              "Idempotency-Key": key,
            },
            body: JSON.stringify({ token }),
          });
          const wasSent = sent;
          sent = true;
          if (response.ok) {
            accepted();
          } else if (response.status === 401) {
            if (wasSent && (await acceptedEarlier())) {
              accepted();
            } else {
              finish("Сессия истекла. Войдите в аккаунт и снова откройте ссылку из письма.");
            }
          } else if (response.status === 403) {
            finish("Ссылка предназначена для другого аккаунта. Войдите в нужный аккаунт и откройте её снова.");
          } else if (response.status === 409) {
            finish("Удаление сейчас невозможно: в системе должен остаться другой администратор доступа.");
          } else if (response.status === 400 || response.status === 429) {
            finish("Ссылка недействительна или устарела. Запросите удаление заново.");
          } else {
            retry("Не удалось подтвердить удаление. Попробуйте ещё раз.");
          }
        } catch {
          sent = true;
          retry("Не удалось подтвердить удаление. Попробуйте ещё раз.");
        }
      });
    </script>
  </body>
</html>
`;
