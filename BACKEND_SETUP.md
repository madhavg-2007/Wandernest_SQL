
# WanderNest — Backend Setup Guide

## 1. Project Architecture

WanderNest uses the following architecture:

React + Vite Frontend → Node.js + Express Backend → MySQL Database

The frontend communicates with the Express backend through REST APIs. The backend handles authentication, bookings, payments, travel-related operations and database interactions.

## 2. Prerequisites

Install the following before starting:

- Node.js (LTS version recommended)
- npm
- MySQL Server 8+
- MySQL Workbench (recommended)
- Git

Verify installations:

```bash
node --version
npm --version
mysql --version
```

## 3. Install Dependencies

Open a terminal in the project root:

```bash
npm install
```

Install backend dependencies:

```bash
cd backend
npm install
```

## 4. Environment Configuration

### Backend environment

Inside the `backend` folder, create a `.env` file by copying `.env.example`.

Windows PowerShell:

```powershell
Copy-Item .env.example .env
```

Configure the values in `backend/.env`:

```env
PORT=5000
FRONTEND_ORIGIN=http://localhost:5173

DB_HOST=localhost
DB_PORT=3306
DB_USER=root
DB_PASSWORD=your_mysql_password
DB_NAME=wandernest_db

JWT_SECRET=your_long_random_secret

RAZORPAY_KEY_ID=
RAZORPAY_KEY_SECRET=
RAZORPAY_WEBHOOK_SECRET=

OSM_CONTACT_EMAIL=

GEMINI_API_KEY=
GEMINI_MODEL=gemini-3.1-flash-lite
```

Replace placeholder values with your own local configuration.

Do not share or commit the `.env` file.

### Frontend environment

The root `.env.example` contains the frontend configuration.

Create a root `.env` file and configure:

```env
VITE_API_URL=http://localhost:5000
VITE_GOOGLE_MAPS_BROWSER_KEY=your_restricted_google_places_browser_key
```

Never put backend secrets in frontend environment variables.

## 5. MySQL Database Setup

1. Start the MySQL server.
2. Open MySQL Workbench.
3. Connect to your local MySQL instance.
4. Create or select the database configured in `DB_NAME`.
5. Inspect the SQL schema at:

```text
backend/database/schema.sql
```

6. Execute the schema against the intended project database.

Make sure the database name and credentials in `backend/.env` match your MySQL configuration.

Do not execute seed scripts against an existing database without first checking what data they insert or modify.

## 6. Start the Backend

Open a terminal:

```powershell
cd backend
npm run dev
```

The backend uses port `5000` by default.

Health endpoint:

```text
http://localhost:5000/api/health
```

## 7. Start the Frontend

Open a second terminal in the project root:

```bash
npm run dev
```

Vite normally starts the frontend at:

```text
http://localhost:5173
```

Keep both frontend and backend terminals running during development.

## 8. Backend Test Commands

Run these commands from the `backend` directory:

```bash
npm run test:auth
npm run test:auth-api
npm run test:bookings
npm run test:integration
```

Run the complete backend test suite:

```bash
npm test
```

Use a separate test database for integration tests. Do not point tests at a database containing important project data.

## 9. API Areas

The Express backend provides API functionality for:

- Authentication
- Bookings
- Payments
- Razorpay webhooks
- Travel-related operations
- Document-related operations
- AI chat
- Health checks

The API routes are mounted by `backend/server.js`.

## 10. Payments and External Services

- Razorpay credentials must remain on the backend.
- Configure Razorpay keys only when payment functionality is being tested.
- Configure the webhook secret separately.
- Gemini AI functionality requires a valid API key.
- OpenStreetMap-related functionality may require a contact email.
- External service failures should be checked independently from MySQL connectivity.

Do not expose payment secrets, JWT secrets or AI API keys in frontend code.

## 11. Important Security Notes

- Never commit `.env` files.
- Never expose database credentials in frontend code.
- Use a strong JWT secret.
- Use a separate database for automated tests.
- Do not blindly retry payment or refund operations after an uncertain response.
- Review database changes before running scripts against existing data.

## 12. Troubleshooting

### MySQL connection error

Check:
- MySQL service is running.
- DB_HOST and DB_PORT are correct.
- DB_USER and DB_PASSWORD are correct.
- The database configured in DB_NAME exists.

### Backend environment error

Check that `backend/.env` exists and contains the required database variables.

### Frontend cannot connect to backend

Check:
- Backend is running.
- VITE_API_URL points to the correct backend URL.
- FRONTEND_ORIGIN matches the frontend origin.

### Port already in use

Stop the process using the port or configure another available port.

---

**Development architecture:** React + Vite, Node.js, Express.js and MySQL.
