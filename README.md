# portainer-deploy-stack-action

Deploy your services to [Docker Swarm](https://docs.docker.com/engine/swarm/) cluster via [Portainer](https://www.portainer.io). 

## Features
 - create stack if not exists, update if already exists
 - grant access to spicified teams
 - works via [Portainer API](https://documentation.portainer.io/archive/1.23.2/API/)
 - waits for the deployment result (see below)

## Usage

```yaml
name: CI

on:
  push:
    branches:
      - main 

jobs:
  deploy:
    name: Deploy
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v2
      - uses: telemetr-me/portainer-deploy-stack-action
        with:
          # url of Poratainer instance
          portainer-url: ${{ secrets.PORTAINER_URL }}

          # portainer auth
          portainer-username: ${{ secrets.PORTAINER_USERNAME }}
          portainer-password: ${{ secrets.PORTAINER_PASSWORD }}
          
          # internal portainer cluster id
          portainer-endpoint: 1
          
          # stack name
          stack-name: whoami

          # docker stack file location
          stack-file: .github/stack/staging.yml
          
          # vars to substitute in stack
          stack-vars: |
            DOMAIN: whoami.${{ secrets.DOMAIN }}

          # grant access for specified teams
          teams: Microservices, Telemetr Family

          # сколько минут ждать итога выката (необязательно, по умолчанию 15)
          wait-timeout-minutes: 15
```

### Ожидание итога выката

Portainer до 2.40 выкатывает стек прямо внутри запроса на обновление, и ответ
приходит, когда выкат закончен. Начиная с 2.41 выкат идёт в фоне: запрос
отвечает `200` сразу, у стека состояние `Status = 3` (выкатывается), а потом
`1` (готов) или `4` (ошибка). Поэтому после обновления или создания стека
экшен опрашивает `GET /api/stacks/{id}` каждые 10 секунд:

| Status | Что делает экшен |
|---|---|
| `1` (готов), в истории выката нет ошибки | успех, шаг завершается |
| `1` (готов), но в `DeploymentStatus` есть запись со статусом `4` | падает с текстом этой ошибки (см. ниже) |
| `3` (выкатывается) | ждёт дальше |
| `4` (ошибка) | падает с текстом ошибки Portainer (последняя запись `DeploymentStatus`) |
| `2` (остановлен) | падает: после выката стек должен работать, а Portainer сам переводит обновлённый стек в `1` |
| любой другой | падает |

Если за `wait-timeout-minutes` (по умолчанию 15) итога нет, шаг падает; сам
выкат при этом продолжается в Portainer. Твёрдого срока у него нет: состояние `3`,
которое не меняется и дальше, снимает только перезапуск Portainer (стек станет `4`).
Единичные сбои опроса (обрыв, ответы 5xx, например при перезапуске
Portainer) терпятся, после 12 подряд шаг падает. Если выкат того же стека уже
идёт, Portainer на повторное обновление отвечает `409`: шаг падает с понятным
сообщением, повторить нужно после окончания предыдущего выката.

Состояние `4` в Portainer 2.45 временное: раз в минуту он проверяет стеки с
ошибкой и возвращает им `1`, если их сервисы работают. А работать могут и старые
сервисы, когда выкат упал, не дойдя до них. Поэтому экшен смотрит не только на
`Status`, но и на историю `DeploymentStatus`: Portainer начинает её заново с
каждым выкатом, и запись об ошибке в ней всегда относится к текущему.

После ошибки не спешите с повтором: выкат стека, который ещё в состоянии `4`,
Portainer начинает со сноса всего стека (сервисы, секреты, конфиги, сети) и только
потом ставит его заново. Для работающего сервиса это простой. Дождитесь, пока
состояние вернётся к `1`, обычно это минута. Текст ошибки после такого повтора может
относиться и к сносу, а не к самому выкату.

Со старым Portainer (2.39 и раньше) стек после запроса уже в состоянии `1`,
поэтому ожидание заканчивается на первом же опросе.

### Локальная разработка
Для запуска локально необходимо установить nodejs нужной версии, на данный момент это 16я версия, сделать можно вот так:

```bash
    curl -sL https://deb.nodesource.com/setup_16.x | sudo -E bash -
    sudo apt install -y nodejs
```
Либо можно использовать docker, для этого можно создать docker-compose.yml следующего содержания:
```bash
services:
  app:
    image: node:16-bullseye
    container_name: my-node-app
    working_dir: /app
    volumes:
      - ./:/app
    stdin_open: true
    tty: true
    command: bash
```
Затем для сборки проекта необходимо выполнить команды из `.github/workflows/ci.yml`, а именно:
```bash
npm ci
npm run format-check
npm run lint
npm run build
npm run package
```
После этого должны будут обновиться файлы в `dist/`.
Команды, которые запускаются после `npm run `, например `lint` описаны в `package.json`.

На данный момент, при запуске `npm run package` может возникнуть ошибка:
`HookWebpackError: ENOENT: no such file or directory, open '/package.json'`

Эта ошибка возникает при запуске "подкоманды" т.е.:
`ncc build --source-map --license licenses.txt`

Сам `ncc` ожидает, что файл `package.json` находится либо в корне, либо в той дирректории откуда запускается команда.
Но т.к. сам исполняемый файл подтягивается как зависимость и фактически лежит в `./node_modules/.bin/ncc` то получатся и `package.json` должен лежать рядом.

Для решения этой проблемы можно установить `ncc` глобально:
`npm install -g @vercel/ncc`

И после этого уже компилятор отрабатывает корректно:
```bash
root@5dc44e499785:/app# ncc version
0.38.3
root@5dc44e499785:/app# ncc build --source-map --license licenses.txt
ncc: Version 0.38.3
ncc: Compiling file index.js into CJS
  39kB  dist/licenses.txt
  40kB  dist/sourcemap-register.js
1450kB  dist/index.js
1531kB  dist/index.js.map
1531kB  dist/index.js.map
3060kB  [2079ms] - ncc 0.38.3
root@5dc44e499785:/app# 
```
Если компилятор не знает "что ему компилировать", то это можно указать явно:
```bash
ncc build /app/lib/main.js --source-map --license licenses.txt
```






