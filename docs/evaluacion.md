# Evaluación offline del recomendador

Generado con `docker compose exec recomendador python evaluate.py` (`services/recomendador/evaluate.py`) sobre los datos ya limpios, el 06/12/2026.

## Metodología

- **Datos:** reseñas de usuarios identificados con nota entera 1–5, incluidas las imputadas por el LLM.
- **Partición:** se separa al azar el 20% de las reseñas de cada usuario como prueba (semilla 42). El resto es el conjunto de entrenamiento.
- **Entrenamiento:** se usa el mismo código que el servicio. El contenido (TF-IDF) se calcula sobre todo el catálogo, que no incluye notas. El SVD (`n_factors=50`, `n_epochs=20`, `reg_all=0.05`) y el perfil de cada usuario usan solo el conjunto de entrenamiento.
- **RMSE:** compara el SVD con un baseline de media global + sesgos de usuario y de película (`BaselineOnly` de Surprise) sobre las reseñas de prueba.
- **precision@10 y recall@10:** se calculan para cada usuario con al menos una reseña de prueba con nota ≥ 4. Las películas que el usuario tiene en entrenamiento se excluyen, y el ranking es sobre todo el catálogo. Una película recomendada es relevante si está en sus reseñas de prueba con nota ≥ 4. El resultado es el promedio entre usuarios.
  - **Popularidad:** top por rating ponderado de IMDb (WR).
  - **Solo SVD:** estimación del SVD para todo el catálogo.
  - **Solo contenido:** similitud coseno con el perfil TF-IDF del usuario.
  - **Híbrido:** lo que sirve el servicio (`0,5·svd + 0,35·contenido + 0,15·calidad` sobre los candidatos).

## Resultados

- Reseñas válidas: 60.207 (48.165 de entrenamiento y 12.042 de prueba).
- Usuarios evaluados en el ranking: 1.920.
- Catálogo: 19.151 películas.
- Tiempo total: 20 s.

| Modelo | RMSE |
|---|---|
| Baseline (media + sesgos) | 0,8090 |
| SVD | 0,8103 |

| Estrategia | precision@10 | recall@10 |
|---|---|---|
| Popularidad (WR) | 0,0017 | 0,0060 |
| Solo SVD | 0,0016 | 0,0043 |
| Solo contenido | 0,0003 | 0,0009 |
| Híbrido | 0,0015 | 0,0038 |

### Características del dataset que explican los números

| Medición | Valor |
|---|---|
| Películas con 1 / 2 / 3 reseñas válidas | 4.865 / 2.124 / 1.195 (de 12.231 reseñadas) |
| Reseñas en las 100 películas más reseñadas | 3.932 de 60.207 (6,5%) |
| Desvío de la nota media entre usuarios | 0,18 |
| Nota media de las reseñas según `imdb.rating` de la película | 1,3 (IMDb 1–2) · 2,1 (3–4) · 3,0 (5–6) · 4,0 (7–8) · 4,5 (9) |

## Conclusión

**El SVD no supera al baseline de media + sesgos (0,810 contra 0,809).** La nota de una reseña depende casi solo de la calidad de la película (el `imdb.rating`) y muy poco de cada usuario: las medias por usuario apenas varían. Esa estructura la captura entera el sesgo de cada película. No queda una interacción usuario-película que los factores latentes puedan aprender, y la regularización los lleva a casi cero.

**La precisión es baja para todas las estrategias, y es lo esperable con estos datos.**
- Cada usuario tiene unas 6 reseñas de prueba repartidas entre 19.151 películas.
- El 40% de las películas reseñadas tiene una sola reseña.
- Ningún ranking puede anticipar cuál de esas miles de películas va a reseñar un usuario.

El orden relativo sí es informativo. Popularidad, SVD e híbrido quedan en el mismo rango, porque los tres terminan favoreciendo películas bien puntuadas en IMDb, que es lo que predice la nota. Solo contenido queda último: recomienda películas parecidas a las que el usuario ya vio, pero si las va a puntuar alto depende de su calidad, no del parecido.

**Por qué se mantiene el híbrido aunque no gane en estas métricas:**
- Personaliza cada lista, y la popularidad pura sería la misma lista para todos.
- Explica cada recomendación con una película que el usuario puntuó alto.
- Incorpora las reseñas nuevas en el momento.

Con reseñas reales, donde los gustos de cada usuario pesan más que la calidad de la película, el componente colaborativo debería aportar más. Este mismo script permite medirlo y ajustar `HYBRID_ALPHA`, `HYBRID_BETA` y `HYBRID_GAMMA`.
