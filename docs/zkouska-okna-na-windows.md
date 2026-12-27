# Zkouška okna aplikace na Windows na dálku

Prázdný snímek okna ještě neznamená vadu aplikace. Chromium přestane okno kreslit, když je celé zakryté jiným oknem nebo když je zhasnutý displej. Snímek i strom přístupnosti jsou pak prázdné, přestože aplikace běží správně. Zjištěno při zkouškách 19. listopadu 2026; dvakrát to tehdy vedlo ke zbytečné opravě.

Než prázdné okno nahlásíte jako vadu:

1. Probuďte displej klávesou i myší. Samotný malý pohyb myši nestačí jako důkaz.
2. Spusťte aplikaci tak, aby šla do popředí jako po kliknutí na zástupce: `cmd /c start "" "<cesta k aplikaci>"`. Aplikace spuštěná naplánovanou úlohou se může otevřít za jiným oknem.
3. Ověřte, které okno je vpředu.
4. Teprve potom pořiďte snímek a přečtěte strom přístupnosti.

Displej při zkoušce nezhasínejte, pokud zhasnutí není předmětem zkoušky. Dlouhou zkoušku připravte tak, aby na počítači doběhla a uklidila po sobě i po přerušení vzdáleného spojení.
