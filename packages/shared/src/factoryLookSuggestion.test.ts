import { expect, it } from "@effect/vitest";

import { briefSuggestsLook } from "./factoryLookSuggestion.ts";

it.each([
  [
    "en",
    "Make the order button green",
    "Make the menu easier to use on a phone",
    "Add our opening hours",
  ],
  [
    "de",
    "Der Bestellknopf soll grün sein",
    "Das Menü ist auf dem Handy zu breit",
    "Bitte die Öffnungszeiten ergänzen",
  ],
  ["es", "Pon el botón de pedido en verde", "El menú no cabe en el móvil", "Añade nuestro horario"],
  [
    "fr",
    "Mets le bouton de commande en vert",
    "Le menu ne tient pas sur mobile",
    "Ajoute nos horaires",
  ],
  [
    "pl",
    "Zmień przycisk zamówienia na zielony",
    "Menu nie mieści się na telefonie",
    "Dodaj godziny otwarcia",
  ],
  [
    "pt",
    "Deixe o botão de pedido em cores mais vivas",
    "O menu não cabe no celular",
    "Adicione nosso horário",
  ],
  ["ru", "Сделай кнопку заказа зелёной", "Меню не помещается на телефоне", "Добавь часы работы"],
  [
    "sv",
    "Gör beställningsknappen grön",
    "Menyn får inte plats i mobilen",
    "Lägg till våra öppettider",
  ],
  [
    "ja",
    "注文ボタンを緑にしてください",
    "スマホでメニューがはみ出します",
    "営業時間を追加してください",
  ],
  ["ko", "주문 버튼 색을 바꿔 주세요", "휴대폰에서 메뉴가 잘려요", "영업 시간을 추가해 주세요"],
  ["zh", "把订购按钮改成绿色", "菜单在手机上显示不全", "添加我们的营业时间"],
])("suggests that a person looks, and why, in %s", (_, looks, phone, words) => {
  expect([looks, phone, words].map(briefSuggestsLook)).toEqual(["looks", "phone", null]);
});

it.each([
  "Add a contact form",
  "Show our phone number",
  "Remove the banner about the summer sale",
  "Fix the typo in the heading",
  "Der Brotpreis ist falsch",
  "La sección de verduras no abre",
  'Say "Now in green" under the title',
  "Schreibe „Jetzt in Grün“ unter den Titel",
  "見出しに「緑に」と書いて",
  "Show 'Green' under the heading",
  "Show ‘Don’t go green’ under the heading",
  "Schreibe ‚Jetzt in Grün‘ unter den Titel",
  "Skriv ’Grön’ under rubriken",
  "見出しに'緑に'と書いて",
])("suggests nothing for %s", (brief) => {
  expect(briefSuggestsLook(brief)).toBeNull();
});

it.each([
  "Don't move the menu, make the button green",
  "Mets l'image et l’icône en vert, s'il te plaît",
  "Make the customers' logo and the owners' logo green",
])("does not take the apostrophes in %s for quotes", (brief) => {
  expect(briefSuggestsLook(brief)).toBe("looks");
});
