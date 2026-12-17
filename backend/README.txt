

WANDERNEST - MYSQL BACKEND
==========================

1. TECHNOLOGY STACK
-------------------
- Node.js
- Express.js
- MySQL
- mysql2
- JWT Authentication
- dotenv

2. INSTALLATION
---------------
Open PowerShell in the backend directory:

    npm install

3. ENVIRONMENT CONFIGURATION
----------------------------
Create a .env file using .env.example:

    Copy-Item .env.example .env

Configure the following variables:

    PORT=5000
    FRONTEND_ORIGIN=http://localhost:5173

    DB_HOST=localhost
    DB_PORT=3306
    DB_USER=root
    DB_PASSWORD=your_mysql_password
    DB_NAME=wandernest_db

    JWT_SECRET=your_long_random_secret

Configure Razorpay, OpenStreetMap and Gemini variables
only when the corresponding integrations are required.

Never commit or share your actual .env file.

4. DATABASE SETUP
-----------------
- Start the MySQL server.
- Open MySQL Workbench.
- Configure the database credentials in backend/.env.
- Review backend/database/schema.sql.
- Execute the schema against the intended project database.

Do not run seed scripts against an existing database
without reviewing their effects first.

5. START BACKEND
----------------
Run:

    npm run dev

Default backend URL:

    http://localhost:5000

Health endpoint:

    http://localhost:5000/api/health

6. TESTING
----------
Run individual test suites:

    npm run test:auth
    npm run test:auth-api
    npm run test:bookings
    npm run test:integration

Run all backend tests:

    npm test

Use a separate test database for integration testing.
Do not run automated tests against important production data.

7. FRONTEND CONNECTION
----------------------
Start the React frontend separately from the project root:

    npm run dev

Default frontend URL:

    http://localhost:5173

Configure VITE_API_URL in the root .env file:

    VITE_API_URL=http://localhost:5000

8. SECURITY NOTES
-----------------
- Never commit .env files.
- Never expose database credentials in frontend code.
- Keep JWT and Razorpay secrets on the backend.
- Use a strong JWT secret.
- Review database changes before executing scripts.
- Do not blindly retry uncertain payment or refund operations.

9. PROJECT ARCHITECTURE
-----------------------
React + Vite Frontend
          |
          v
Node.js + Express Backend
          |
          v
MySQL Database

WanderNest MySQL Backend
