# Evaluación offline del recomendador

Generado con `docker compose exec recomendador python evaluate.py` (`services/recomendador/evaluate.py`) sobre los datos ya limpios, el 08/12/2026: 19.150 películas y 60.224 reseñas válidas. Para comparar pesos, el mismo script con otros valores: `docker compose exec -e HYBRID_ALPHA=0.3 -e HYBRID_BETA=0.45 -e HYBRID_GAMMA=0.25 recomendador python evaluate.py`.

## Metodología

- **Datos:** reseñas de usuarios identificados con nota entera 1–5, incluidas las imputadas por el LLM.
- **Partición:** se separa al azar el 20% de las reseñas de cada usuario como prueba (semilla 42). El resto es el conjunto de entrenamiento.
- **Entrenamiento:** se usa el mismo código que el servicio. El contenido (TF-IDF) se calcula sobre todo el catálogo, que no incluye notas. El SVD (`n_factors=50`, `n_epochs=20`, `reg_all=0.05`) y el perfil de cada usuario usan solo el conjunto de entrenamiento.
- **RMSE:** compara el SVD con un baseline de media global + sesgos de usuario y de película (`BaselineOnly` de Surprise) sobre las reseñas de prueba.
- **Estrategias** (top 10 de cada usuario, sin las películas que tiene en entrenamiento, sobre todo el catálogo):
  - **Popularidad:** top por rating ponderado de IMDb (WR).
  - **Solo SVD:** estimación del SVD para todo el catálogo.
  - **Solo contenido:** similitud coseno con el perfil TF-IDF del usuario.
  - **Híbrido:** `α·svd + β·contenido + γ·calidad` sobre los candidatos, en orden de puntaje (λ = 1). Con los pesos del servicio: `0,3·svd + 0,45·contenido + 0,25·calidad` (ver [Elección de los pesos](#elección-de-los-pesos)).
  - **Híbrido + MMR sin siembra:** el híbrido reordenado con Maximal Marginal Relevance, `λ = 0,7`.
  - **Híbrido + MMR (siembra 10):** lo que sirve el servicio. Igual que el anterior, pero la lista arranca como si ya contuviera el top 10 global por WR (ver [MMR](#mmr-y-por-qué-la-siembra)).

### Métricas

Se calculan para cada usuario con al menos una reseña de prueba con nota ≥ 4 (1.910 usuarios).

| Métrica | Definición |
|---|---|
| precision@10 / recall@10 | Una película es relevante si está en las reseñas de prueba del usuario con nota ≥ 4. Promedio entre usuarios |
| Cobertura | Porcentaje del catálogo que aparece en el top 10 de algún usuario |
| Sin reseñas | Porcentaje de las recomendaciones que son películas sin reseñas en entrenamiento: a esas solo llega el contenido |
| Diversidad | 1 − similitud coseno (TF-IDF) promedio entre los pares de cada top 10, promediada entre usuarios |
| Novedad | Promedio de `−log2(popularidad)` de lo recomendado; popularidad = (usuarios que la reseñaron + 1) / (usuarios + 1) |
| Personalización | 1 − proporción promedio de un top 10 que comparten dos usuarios, sobre todos los pares de usuarios |
| Motivos | Distribución de los tipos de motivo que daría el servicio en esos top 10 |

## Elección de los pesos

El SVD empata con el baseline de sesgos ([abajo](#conclusión)), pero era el componente con más peso (`α = 0,5`) y "Popular entre usuarios con gustos parecidos" explicaba el 69% de las recomendaciones. Se probaron cuatro combinaciones con menos peso para el SVD. Todas las filas son la estrategia del servicio (híbrido + MMR con siembra) y usan la prioridad de motivos nueva ([Distribución de los motivos](#distribución-de-los-motivos)). "Aciertos" es precision@10 × 10 × 1.910 usuarios: la cantidad de recomendaciones que el usuario efectivamente reseñó con 4 o 5.

| α / β / γ | precision@10 (aciertos) | recall@10 | Cobertura | Sin reseñas | Diversidad | Novedad | Personalización | "Gustos parecidos" |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| 0,5 / 0,35 / 0,15 (anterior) | 0,0020 (≈38) | 0,0052 | 4,6% | 0,2% | 0,955 | 6,71 | 0,896 | 25,0% |
| **0,3 / 0,45 / 0,25 (elegida)** | 0,0016 (≈31) | 0,0037 | 8,7% | 3,6% | 0,942 | 7,10 | 0,939 | 4,3% |
| 0,3 / 0,5 / 0,2 | 0,0014 (≈27) | 0,0031 | 11,1% | 7,5% | 0,935 | 7,43 | 0,958 | 3,3% |
| 0,3 / 0,55 / 0,15 | 0,0012 (≈23) | 0,0028 | 13,3% | 11,9% | 0,928 | 7,79 | 0,968 | 1,8% |
| 0,2 / 0,55 / 0,25 | 0,0014 (≈27) | 0,0032 | 13,3% | 12,4% | 0,928 | 7,83 | 0,963 | 0,2% |

**Por qué 0,3 / 0,45 / 0,25:**
- Las cuatro mejoran la personalización (0,896 → 0,939–0,968) y la cobertura (4,6% → 8,7–13,3%), así que el criterio que decide es la precisión.
- La elegida es la que **menos precisión pierde**: de ≈38 a ≈31 aciertos sobre 19.100 recomendaciones. Con conteos tan chicos la diferencia está dentro del ruido (z ≈ 0,8 con una aproximación de Poisson, `(38 − 31) / √(38 + 31)`). Las otras pierden más: ≈27 aciertos (z ≈ 1,4) y ≈23 (z ≈ 1,9, ya cerca del umbral de 5%).
- Es también la que menos diversidad pierde (0,955 → 0,942), y deja "gustos parecidos" en el 4,3%.
- Subir más el contenido gana cobertura y novedad, pero recomienda películas peor puntuadas: el recall cae y la calidad (`γ`) es la que sostiene la precisión, porque en este dataset la nota depende de la calidad de la película.

**Lo que se pierde, contado igual:** el recall baja de 0,0052 a 0,0037. Son los mismos ≈7 aciertos de diferencia que la precisión, igual de dentro del ruido, pero es una caída y no una mejora.

## Resultados (pesos del servicio)

- Reseñas válidas: 60.224 (48.176 de entrenamiento y 12.048 de prueba).
- Catálogo: 19.150 películas, 7.989 sin reseñas en entrenamiento.
- Tiempo total: 91 s.

| Modelo | RMSE |
|---|---|
| Baseline (media + sesgos) | 0,8099 |
| SVD | 0,8097 |

| Estrategia | precision@10 | recall@10 | Cobertura | Sin reseñas | Diversidad | Novedad | Personalización |
|---|---|---|---|---|---|---|---|
| Popularidad (WR) | 0,0018 | 0,0053 | 0,1% | 0,0% | 0,974 | 6,72 | 0,019 |
| Solo SVD | 0,0020 | 0,0058 | 0,9% | 0,0% | 0,983 | 6,68 | 0,480 |
| Solo contenido | 0,0002 | 0,0002 | **17,2%** | **37,8%** | 0,871 | **9,60** | **0,962** |
| Híbrido | 0,0017 | 0,0042 | 7,8% | 5,4% | 0,926 | 7,19 | 0,872 |
| Híbrido + MMR sin siembra | 0,0018 | 0,0046 | 7,4% | 2,7% | 0,955 | 6,99 | 0,810 |
| **Híbrido + MMR (siembra 10)** | 0,0016 | 0,0037 | 8,7% | 3,6% | 0,942 | 7,10 | **0,939** |

### Sobre los tops que sirve el servicio (todo el conjunto de reseñas, 2.000 usuarios)

Medido sobre `model.joblib`:

| Medición | Híbrido sin MMR (0,5 / 0,35 / 0,15) | Híbrido + MMR (0,5 / 0,35 / 0,15) | **Híbrido + MMR (0,3 / 0,45 / 0,25, actual)** |
|---|---:|---:|---:|
| Usuarios con *Band of Brothers* en su top 10 | 1.882 | 0 | 0 |
| Películas distintas en algún top 10 | 752 | 883 | **1.506** |
| Usuarios con 2 o más películas de una misma saga en su top 10 | 1.204 | 35 | 77 |
| Películas cuyos 12 similares tienen más de 3 de una misma saga o director | 1.495 | 0 | 0 |

Con más peso del contenido vuelven a aparecer algunas sagas repetidas (35 → 77 usuarios de 2.000): el contenido acerca las películas de una misma saga, y MMR solo las penaliza, no las prohíbe. Sigue lejos de los 1.204 de antes de MMR.

### Características del dataset que explican los números

| Medición | Valor |
|---|---|
| Películas con 1 / 2 / 3 reseñas válidas | 4.864 / 2.124 / 1.195 (de 12.230 reseñadas) |
| Reseñas en las 100 películas más reseñadas | 3.933 de 60.224 (6,5%) |
| Desvío de la nota media entre usuarios | 0,18 |
| Nota media de las reseñas según `imdb.rating` de la película | 1,3 (IMDb 1–2) · 2,1 (3–4) · 3,1 (5–6) · 4,0 (7–8) · 4,5 (9) |

## Conclusión

**La precisión casi no distingue entre estrategias.** Las diferencias entre popularidad, SVD y las variantes del híbrido (0,0016 a 0,0020) son de unos pocos aciertos: con unas 6 reseñas de prueba por usuario repartidas entre 19.150 películas, y el 40% de las películas reseñadas con una sola reseña, ningún ranking puede anticipar qué va a reseñar cada usuario. **La popularidad está a la par en precisión, pero recomienda lo mismo a todos** (personalización 0,019) y cubre el 0,1% del catálogo. Solo contenido queda último en precisión, porque la nota depende de la calidad de la película y no del parecido.

**El SVD no supera al baseline de media + sesgos (0,8097 contra 0,8099).** La nota de una reseña depende casi solo del `imdb.rating` de la película, y muy poco de cada usuario (las medias por usuario apenas varían). Esa estructura la captura entera el sesgo de cada película. No queda interacción usuario-película para los factores latentes, y la regularización los lleva casi a cero. Por eso "Solo SVD" es, en la práctica, otra popularidad (personalización 0,48), y por eso el servicio le da el menor de los tres pesos.

**Donde el híbrido aporta es más allá de la precisión:**
- **Personalización:** el híbrido con MMR llega a 0,939, contra 0,019 de la popularidad y 0,48 del SVD. Dos usuarios comparten en promedio menos de una película de su top 10.
- **Cobertura:** 8,7% del catálogo en la evaluación (1.506 películas distintas en los tops del servicio), contra el 0,1% de la popularidad.
- **Sin repetir sagas:** de 1.204 usuarios con una saga repetida antes de MMR a 77.
- **Explicabilidad honesta:** cada recomendación dice por qué está, y el 88,5% de los motivos nombra algo concreto que comparte con una película que al usuario le gustó (ver [motivos](#distribución-de-los-motivos)).

**Lo que el híbrido todavía no aprovecha: las películas sin reseñas.** Solo contenido es la única estrategia que llega bien a ellas (37,8% de sus recomendaciones, novedad 9,6), pero con precisión casi nula. Con los pesos nuevos pasan del 0,2% al 3,6% de lo recomendado (630 de las 20.000 recomendaciones de los tops del servicio), todavía lejos de lo que pesan en el catálogo (36%).

### MMR y por qué la siembra

MMR elige en cada paso el candidato que maximiza `λ·relevancia − (1−λ)·máx_similitud_con_los_ya_elegidos`, con la similitud TF-IDF del contenido. Se aplica a los 100 mejores candidatos del híbrido.

**MMR solo, sin siembra, empeora la personalización (0,872 → 0,810).** Sube la diversidad dentro de la lista (0,926 → 0,955), pero lo hace eligiendo lo que no se parece a nada de lo ya elegido. Las recomendaciones personales de un usuario se parecen entre sí, porque responden a un mismo gusto. Los éxitos globales (*Band of Brothers*, *Planet Earth*, *The Shawshank Redemption*) no se parecen a ninguna, y MMR los favorece: con los pesos anteriores y λ = 0,7, *Band of Brothers* pasaba de 1.882 a 1.967 usuarios.

**Con siembra**, la lista arranca como si ya tuviera el top 10 global por WR, sin devolverlo. Lo que se parece a ese top paga la penalización de redundancia: esas películas quedan para la fila "Mejor valoradas", que está justo debajo en la misma pantalla. El resultado es personalización 0,939 y cobertura 8,7%. La diversidad dentro de la lista (0,942) queda por encima del híbrido sin reordenar (0,926): en TF-IDF casi todos los pares ya son poco parecidos, y la mejora visible es que no se repiten sagas.

Con datos reales, donde los gustos pesan más que la calidad de la película, el componente colaborativo debería aportar más precisión. El mismo script permite medirlo y ajustar `HYBRID_ALPHA`, `HYBRID_BETA`, `HYBRID_GAMMA` y `MMR_LAMBDA`.

### Distribución de los motivos

El motivo se elige primero por los vínculos de contenido con las películas que el usuario puntuó alto, y "gustos parecidos" solo explica lo que no tiene ninguno (orden completo en [`contratos.md`](contratos.md#http--recomendador-interno-red_back)). Antes, el motivo salía del componente que más subía a la película, y como el SVD tenía el mayor peso, ganaba casi siempre.

En los top 10 de los 2.000 usuarios (20.000 recomendaciones), medido sobre `model.joblib`:

| Motivo | Antes (por componente, 0,5 / 0,35 / 0,15) | Después (por contenido, 0,3 / 0,45 / 0,25) |
|---|---:|---:|
| Popular entre usuarios con gustos parecidos (`gustos_parecidos`) | 13.741 (68,7%) | 574 (2,9%) |
| Porque te gustó *X* (`porque_te_gusto`) | 3.053 (15,3%) | 9.288 (46,4%) |
| Del mismo director que *X* (`mismo_director`) | 1.791 (9,0%) | 4.452 (22,3%) |
| Con *Actor* (también en *X*) (`mismo_actor`) | 1.008 (5,0%) | 3.955 (19,8%) |
| Popular entre todos (`popular`) | 371 (1,9%) | 1.727 (8,6%) |
| Joya poco vista (`joya_poco_vista`) | 36 (0,2%) | 4 (0,0%) |

- **De dónde sale la baja de "gustos parecidos":** la mayor parte es la prioridad. Con los pesos anteriores y la prioridad nueva, `evaluate.py` da 25,0%; bajar `α` la lleva a 4,3% en la evaluación y a 2,9% en los tops del servicio.
- **"Popular entre todos" sube (1,9% → 8,6%):** son recomendaciones sin ningún vínculo de contenido que subió la calidad. Es el motivo honesto para ellas.
- **"Joya poco vista" casi desaparece (36 → 4),** aunque los tops del servicio tienen 630 películas sin reseñas (3,2%): casi todas comparten director, actor o un parecido alto con algo que al usuario le gustó, y ese vínculo es un motivo más informativo que "nadie la reseñó".
