# 이미지 → PDF

여러 장의 이미지를 올려 순서를 정하고 PDF 한 파일로 합치는 정적 웹앱입니다. 서버가 없고 모든 처리는 브라우저에서 이루어집니다.

## 화질 보존 방식
- **JPG**: 원본 바이트를 그대로 PDF에 삽입합니다(재인코딩 없음, 추출 시 바이트 동일). ICC 프로필도 유지합니다.
- **PNG**: 일반적인 PNG는 압축 데이터를 그대로 삽입합니다. 투명 PNG 등 예외는 원본 픽셀을 무손실(Flate)로 저장합니다.
- **WebP/GIF/BMP/AVIF/HEIC**: 디코딩한 원본 픽셀을 무손실로 저장합니다(HEIC는 PNG로 변환 후 삽입).
- 회전(EXIF·사용자 회전)은 픽셀이 아니라 PDF 변환 행렬로만 처리합니다.

## 실행
`index.html`을 브라우저로 열거나 정적 호스팅(GitHub Pages 등)에 올리면 됩니다.
```bash
python3 -m http.server 8000
```

## 구성
`pdf.js`(PDF 작성기) · `app.js`(UI) · `vendor/`(Sortable.js, heic2any — MIT/ISC 계열)
