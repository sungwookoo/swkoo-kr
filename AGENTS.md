# 포트폴리오를 수정하는 Codex 작업

이 지침은 정기 갱신과 수동 편집 모두에 적용합니다. 다른 서비스 작업에는 적용하지 않습니다.

- 시작할 때 최신 origin/main의 이 파일과 docs/portfolio.md를 읽습니다. 회사 PC에 남은 초안이나 이전 주의 HTML을 통째로 덮어쓰지 않습니다. 기존 작업 트리에 미커밋 변경이 있다면 보존합니다.
- 공개 원고는 apps/frontend/public/portfolio/index.html입니다. 하나의 원고로 /portfolio와 /portfolio/backend를 제공합니다. 백엔드 개발 경험이 먼저 보이도록 하고, 상세 근거는 접힌 상태로 둡니다.
- 새 기록을 선별하고 Humanizer 원칙으로 문장을 다듬는 방법, 측정 조건, 개인정보, PR 절차는 docs/portfolio.md의 주간 갱신 절차를 따릅니다.
- apps/frontend에서 npm run test:e2e -- portfolio.spec.ts security-headers.spec.ts를 실행합니다. 로컬 실행이 어려우면 PR의 필수 smoke 결과를 확인합니다. 주간 원고 수정으로 검사가 실패하면 원고를 바로잡습니다. 검사를 삭제하거나 건너뛰지 않습니다.
