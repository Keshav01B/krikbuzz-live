export interface Team { name: string; short: string; players: string[]; keeper: string }

/** Invented teams and players: a demo match should not put words or scores on real people. */
export const DEMO_TEAMS: [Team, Team] = [
  {
    name: 'Jaipur Jharokhas', short: 'JPR', keeper: 'Dev Bhandari',
    players: ['Arjun Rathore', 'Veer Shekhawat', 'Kabir Solanki', 'Dev Bhandari', 'Ishaan Mathur', 'Rehan Qureshi',
      'Yash Meena', 'Harsh Gehlot', 'Nakul Bishnoi', 'Omkar Jangid', 'Tanmay Purohit'],
  },
  {
    name: 'Kochi Monsoons', short: 'KOC', keeper: 'Jithin Nambiar',
    players: ['Nivin Menon', 'Adithya Warrier', 'Roshan Kurian', 'Jithin Nambiar', 'Sanal Pillai', 'Abhijith Thomas',
      'Fahad Rawther', 'Vishnu Panicker', 'Basil Cherian', 'Midhun Das', 'Akhil Varghese'],
  },
];
