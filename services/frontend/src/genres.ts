// Spanish labels for the dataset's genres; the API and the URLs keep the original value.
const LABELS: Record<string, string> = {
  Action: 'Acción',
  Adventure: 'Aventura',
  Animation: 'Animación',
  Biography: 'Biografía',
  Comedy: 'Comedia',
  Crime: 'Policial',
  Documentary: 'Documental',
  Drama: 'Drama',
  Family: 'Familiar',
  Fantasy: 'Fantasía',
  'Film-Noir': 'Cine negro',
  History: 'Historia',
  Horror: 'Terror',
  Music: 'Música',
  Musical: 'Musical',
  Mystery: 'Misterio',
  News: 'Noticias',
  Romance: 'Romance',
  'Sci-Fi': 'Ciencia ficción',
  Short: 'Cortometraje',
  Sport: 'Deporte',
  'Talk-Show': 'Talk show',
  Thriller: 'Suspenso',
  War: 'Bélico',
  Western: 'Western',
};

export function genreLabel(genre: string): string {
  return LABELS[genre] ?? genre;
}
