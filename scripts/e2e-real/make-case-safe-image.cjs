const sharp = require('../../backend/node_modules/sharp');
(async () => {
  const svg = `<svg width="900" height="700" xmlns="http://www.w3.org/2000/svg">
    <rect width="900" height="700" fill="#d8d5cc"/>
    <ellipse cx="450" cy="590" rx="280" ry="55" fill="#aaa69b"/>
    <circle cx="450" cy="340" r="210" fill="#777d7b" stroke="#4f5654" stroke-width="18"/>
    <circle cx="450" cy="340" r="105" fill="#c4c7c2" stroke="#626966" stroke-width="14"/>
    ${Array.from({ length: 8 }, (_, i) => {
      const a = i * Math.PI / 4;
      const x = 450 + Math.cos(a) * 155;
      const y = 340 + Math.sin(a) * 155;
      return `<circle cx="${x}" cy="${y}" r="22" fill="#3f4644"/>`;
    }).join('')}
    <rect x="375" y="525" width="150" height="85" rx="18" fill="#5b625f"/>
  </svg>`;
  await sharp(Buffer.from(svg)).jpeg({ quality: 92 }).toFile('docs/测试素材库/公开流程机械零件测试图.jpg');
  console.log('SAFE_TEST_IMAGE_CREATED');
})();
