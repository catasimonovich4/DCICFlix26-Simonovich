# Evaluación offline del recomendador

Generado con `docker compose exec recomendador python evaluate.py` (`services/recomendador/evaluate.py`) sobre los datos ya limpios, el 07/12/2026: 19.150 películas, después de la deduplicación ajustada.

## Metodología

- **Datos:** reseñas de usuarios identificados con nota entera 1–5, incluidas las imputadas por el LLM.
- **Partición:** se separa al azar el 20% de las reseñas de cada usuario como prueba (semilla 42). El resto es el conjunto de entrenamiento.
- **Entrenamiento:** se usa el mismo código que el servicio. El contenido (TF-IDF) se calcula sobre todo el catálogo, que no incluye notas. El SVD (`n_factors=50`, `n_epochs=20`, `reg_all=0.05`) y el perfil de cada usuario usan solo el conjunto de entrenamiento.
- **RMSE:** compara el SVD con un baseline de media global + sesgos de usuario y de película (`BaselineOnly` de Surprise) sobre las reseñas de prueba.
- **Estrategias** (top 10 de cada usuario, sin las películas que tiene en entrenamiento, sobre todo el catálogo):
  - **Popularidad:** top por rating ponderado de IMDb (WR).
  - **Solo SVD:** estimación del SVD para todo el catálogo.
  - **Solo contenido:** similitud coseno con el perfil TF-IDF del usuario.
  - **Híbrido:** `0,5·svd + 0,35·contenido + 0,15·calidad` sobre los candidatos, en orden de puntaje (λ = 1).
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

## Resultados

- Reseñas válidas: 60.224 (48.176 de entrenamiento y 12.048 de prueba).
- Catálogo: 19.150 películas, 7.989 sin reseñas en entrenamiento.
- Tiempo total: 75 s.

| Modelo | RMSE |
|---|---|
| Baseline (media + sesgos) | 0,8099 |
| SVD | 0,8097 |

| Estrategia | precision@10 | recall@10 | Cobertura | Sin reseñas | Diversidad | Novedad | Personalización |
|---|---|---|---|---|---|---|---|
| Popularidad (WR) | 0,0018 | 0,0053 | 0,1% | 0,0% | 0,974 | 6,72 | 0,019 |
| Solo SVD | 0,0020 | 0,0058 | 0,9% | 0,0% | 0,983 | 6,68 | 0,480 |
| Solo contenido | 0,0002 | 0,0002 | **17,2%** | **37,8%** | 0,871 | **9,60** | **0,962** |
| Híbrido | 0,0019 | 0,0051 | 4,1% | 0,2% | 0,953 | 6,73 | 0,708 |
| Híbrido + MMR sin siembra | 0,0021 | 0,0055 | 3,9% | 0,1% | 0,970 | 6,70 | 0,648 |
| **Híbrido + MMR (siembra 10)** | 0,0020 | 0,0052 | 4,6% | 0,2% | 0,955 | 6,71 | **0,896** |

### Sobre los tops que sirve el servicio (todo el conjunto de reseñas, 2.000 usuarios)

Medido sobre `model.joblib` antes y después de este cambio:

| Medición | Antes (híbrido) | Después (híbrido + MMR) |
|---|---:|---:|
| Usuarios con *Band of Brothers* en su top 10 | 1.882 | 0 |
| Películas distintas en algún top 10 | 752 | 883 |
| Usuarios con 2 o más películas de una misma saga en su top 10 | 1.204 | 35 |
| Películas cuyos 12 similares tienen más de 3 de una misma saga o director | 1.495 | 0 |

### Características del dataset que explican los números

| Medición | Valor |
|---|---|
| Películas con 1 / 2 / 3 reseñas válidas | 4.864 / 2.124 / 1.195 (de 12.230 reseñadas) |
| Reseñas en las 100 películas más reseñadas | 3.933 de 60.224 (6,5%) |
| Desvío de la nota media entre usuarios | 0,18 |
| Nota media de las reseñas según `imdb.rating` de la película | 1,3 (IMDb 1–2) · 2,1 (3–4) · 3,1 (5–6) · 4,0 (7–8) · 4,5 (9) |

## Conclusión

**La precisión no distingue entre estrategias.** Las diferencias entre popularidad, SVD y las variantes del híbrido (0,0018 a 0,0021) son ruido: con unas 6 reseñas de prueba por usuario repartidas entre 19.150 películas, y el 40% de las películas reseñadas con una sola reseña, ningún ranking puede anticipar qué va a reseñar cada usuario. **La popularidad está a la par en precisión, pero recomienda lo mismo a todos** (personalización 0,019) y cubre el 0,1% del catálogo. Solo contenido queda último en precisión, porque la nota depende de la calidad de la película y no del parecido.

**El SVD no supera al baseline de media + sesgos (0,8097 contra 0,8099).** La nota de una reseña depende casi solo del `imdb.rating` de la película, y muy poco de cada usuario (las medias por usuario apenas varían). Esa estructura la captura entera el sesgo de cada película. No queda interacción usuario-película para los factores latentes, y la regularización los lleva casi a cero. Por eso "Solo SVD" es, en la práctica, otra popularidad (personalización 0,48).

**Donde el híbrido aporta es más allá de la precisión:**
- **Personalización:** el híbrido con MMR llega a 0,896, contra 0,019 de la popularidad y 0,48 del SVD. Dos usuarios comparten en promedio una película de su top 10, en lugar de casi todas.
- **Cobertura:** 4,6% del catálogo (883 películas distintas en los tops del servicio), contra el 0,1% de la popularidad.
- **Sin repetir sagas:** el top de cada usuario deja de tener *The Godfather* y *The Godfather: Part II* juntas (de 1.204 usuarios con una saga repetida a 35).
- **Explicabilidad:** cada recomendación dice por qué está (ver los [tipos de motivo](contratos.md#http--recomendador-interno-red_back)).

**Lo que el híbrido todavía no aprovecha: las películas sin reseñas.** Solo contenido es la única estrategia que llega a ellas (37,8% de sus recomendaciones, novedad 9,6), pero con precisión casi nula. En el híbrido, el SVD y la calidad dominan el puntaje y esas películas quedan en el 0,2%; en el servicio aparecen como "Joya poco vista" (36 de las 20.000 recomendaciones de los top 10). Subir `HYBRID_BETA` las haría más frecuentes, a costa de recomendar películas peor puntuadas.

### MMR y por qué la siembra

MMR elige en cada paso el candidato que maximiza `λ·relevancia − (1−λ)·máx_similitud_con_los_ya_elegidos`, con la similitud TF-IDF del contenido. Se aplica a los 100 mejores candidatos del híbrido.

**MMR solo, sin siembra, empeora la personalización (0,708 → 0,648).** Sube la diversidad dentro de la lista (0,953 → 0,970), pero lo hace eligiendo lo que no se parece a nada de lo ya elegido. Las recomendaciones personales de un usuario se parecen entre sí, porque responden a un mismo gusto. Los éxitos globales (*Band of Brothers*, *Planet Earth*, *The Shawshank Redemption*) no se parecen a ninguna, y MMR los favorece: con λ = 0,7, *Band of Brothers* pasaba de 1.882 a 1.967 usuarios.

**Con siembra**, la lista arranca como si ya tuviera el top 10 global por WR, sin devolverlo. Lo que se parece a ese top paga la penalización de redundancia: esas películas quedan para la fila "Mejor valoradas", que está justo debajo en la misma pantalla. El resultado es personalización 0,896 y cobertura 4,6%, con la misma precisión. La diversidad dentro de la lista (0,955) queda apenas por encima del híbrido: en TF-IDF casi todos los pares ya son poco parecidos, y la mejora visible es que no se repiten sagas.

Con datos reales, donde los gustos pesan más que la calidad de la película, el componente colaborativo debería aportar más precisión. El mismo script permite medirlo y ajustar `HYBRID_ALPHA`, `HYBRID_BETA`, `HYBRID_GAMMA` y `MMR_LAMBDA`.

### Distribución de los motivos

En los top 10 del servicio (20.000 recomendaciones):

| Motivo | Cantidad |
|---|---:|
| Popular entre usuarios con gustos parecidos (`gustos_parecidos`) | 13.741 (69%) |
| Porque te gustó *X* (`porque_te_gusto`) | 3.053 |
| Del mismo director que *X* (`mismo_director`) | 1.791 |
| Con *Actor* (también en *X*) (`mismo_actor`) | 1.008 |
| Popular entre todos (`popular`) | 371 |
| Joya poco vista (`joya_poco_vista`) | 36 |

Predomina "gustos parecidos" porque el SVD tiene el mayor peso (`α = 0,5`) y es el que más sube a la mayoría de las películas por encima de los demás candidatos. Es lo que hace el modelo, no una elección de la interfaz.
